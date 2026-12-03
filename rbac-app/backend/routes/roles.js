const express = require("express");
const Role = require("../models/Role");
const User = require("../models/User");
const Permission = require("../models/Permission");
const { authenticate, requirePermission } = require("../middleware/auth");
const { missingPermissions } = require("../utils/rbac");
const {
  fail,
  detail,
  notAllowedFields,
  isObjectId,
  parsePaging,
  parseSort,
  escapeRegex,
  pageMeta,
  roleView,
} = require("../utils/http");

const router = express.Router();
router.use(authenticate);

const countUsers = (roleId) =>
  User.countDocuments({ roles: roleId, status: { $ne: "deleted" } });

async function loadRole(req, res, next) {
  const { roleId } = req.params;
  const role = isObjectId(roleId) ? await Role.findById(roleId) : null;
  if (!role) {
    return fail(res, 404, "ROLE_NOT_FOUND", "Không tìm thấy vai trò.");
  }
  req.role = role;
  next();
}

async function checkPermissionList(perms) {
  if (!Array.isArray(perms) || !perms.every((p) => typeof p === "string")) {
    return {
      status: 400,
      code: "VALIDATION_ERROR",
      message: "Dữ liệu đầu vào không hợp lệ.",
      details: [
        detail("permissions", "INVALID_TYPE", "permissions phải là mảng mã quyền."),
      ],
    };
  }
  const known = new Set(
    (await Permission.find({ code: { $in: perms } })).map((p) => p.code)
  );
  const unknown = perms.filter((p) => !known.has(p));
  if (unknown.length) {
    return {
      status: 400,
      code: "PERMISSION_NOT_FOUND",
      message: "Có mã quyền không tồn tại trong danh mục.",
      details: unknown.map((p) =>
        detail("permissions", "NOT_FOUND", `Quyền '${p}' không tồn tại.`)
      ),
    };
  }
  return null;
}

// R1: GET /roles
router.get("/", requirePermission("roles:read"), async (req, res) => {
  const q = req.query;
  const details = [];
  const { page, limit } = parsePaging(q, details);
  const sort = parseSort(
    q.sort || "name",
    ["name", "code", "createdAt"],
    details
  );

  if (details.length) {
    return fail(
      res,
      400,
      "INVALID_QUERY_PARAMETER",
      "Tham số truy vấn không hợp lệ.",
      details
    );
  }

  const filter = {};
  if (q.q && String(q.q).trim()) {
    const re = { $regex: escapeRegex(String(q.q).trim()), $options: "i" };
    filter.$or = [{ name: re }, { code: re }];
  }

  const [roles, totalItems] = await Promise.all([
    Role.find(filter)
      .sort({ ...sort, _id: 1 })
      .skip((page - 1) * limit)
      .limit(limit),
    Role.countDocuments(filter),
  ]);

  const counts = await Promise.all(roles.map((r) => countUsers(r._id)));
  res.json({
    data: roles.map((r, i) => roleView(r, counts[i])),
    meta: pageMeta(page, limit, totalItems),
  });
});

// R2: POST /roles
router.post("/", requirePermission("roles:create"), async (req, res) => {
  const body = req.body || {};
  const details = notAllowedFields(body, [
    "code",
    "name",
    "description",
    "permissions",
  ]);
  if (details.length) {
    return fail(
      res,
      400,
      "VALIDATION_ERROR",
      "Dữ liệu đầu vào không hợp lệ.",
      details
    );
  }

  const perms = body.permissions === undefined ? [] : body.permissions;
  const permErr = await checkPermissionList(perms);
  if (permErr) {
    return fail(
      res,
      permErr.status,
      permErr.code,
      permErr.message,
      permErr.details
    );
  }

  const missing = missingPermissions(perms, req.permissions);
  if (missing.length) {
    return fail(
      res,
      403,
      "PRIVILEGE_ESCALATION",
      `Không thể cấp quyền bạn không sở hữu: ${missing.join(", ")}.`
    );
  }

  if (body.code && (await Role.exists({ code: String(body.code).trim() }))) {
    return fail(res, 409, "ROLE_CODE_EXISTS", "Mã vai trò đã tồn tại.");
  }

  const role = await Role.create({
    code: body.code,
    name: body.name,
    description: body.description ?? null,
    isSystem: false,
    permissions: [...new Set(perms)],
  });

  res
    .status(201)
    .location(`${req.baseUrl}/${role._id}`)
    .json(roleView(role, 0));
});

// R3: GET /roles/:roleId
router.get("/:roleId", requirePermission("roles:read"), loadRole, async (req, res) => {
  const count = await countUsers(req.role._id);
  res.json(roleView(req.role, count));
});

// R4: PATCH /roles/:roleId
router.patch(
  "/:roleId",
  requirePermission("roles:update"),
  loadRole,
  async (req, res) => {
    const body = req.body || {};
    const details = notAllowedFields(body, ["name", "description"]);
    if (details.length) {
      return fail(
        res,
        400,
        "VALIDATION_ERROR",
        "Dữ liệu đầu vào không hợp lệ.",
        details
      );
    }

    for (const k of ["name", "description"]) {
      if (k in body) req.role[k] = body[k];
    }
    await req.role.save();
    const count = await countUsers(req.role._id);
    res.json(roleView(req.role, count));
  }
);

// R5: DELETE /roles/:roleId
router.delete(
  "/:roleId",
  requirePermission("roles:delete"),
  loadRole,
  async (req, res) => {
    if (req.role.isSystem) {
      return fail(
        res,
        409,
        "SYSTEM_ROLE_PROTECTED",
        "Không thể xóa vai trò hệ thống."
      );
    }
    if ((await countUsers(req.role._id)) > 0) {
      return fail(
        res,
        409,
        "ROLE_IN_USE",
        "Không thể xóa vai trò đang được gán cho người dùng."
      );
    }
    await req.role.deleteOne();
    res.status(204).end();
  }
);

// RP1: GET /roles/:roleId/permissions
router.get(
  "/:roleId/permissions",
  requirePermission("roles:read"),
  loadRole,
  async (req, res) => {
    const perms = await Permission.find({
      code: { $in: req.role.permissions },
    }).sort({ resource: 1, code: 1 });
    res.json({
      data: perms.map((p) => ({
        code: p.code,
        resource: p.resource,
        action: p.action,
        description: p.description,
      })),
      meta: { totalItems: perms.length },
    });
  }
);

// RP2: PUT /roles/:roleId/permissions
router.put(
  "/:roleId/permissions",
  requirePermission("roles:update"),
  loadRole,
  async (req, res) => {
    const body = req.body || {};
    const details = notAllowedFields(body, ["permissions"]);
    if (details.length) {
      return fail(
        res,
        400,
        "VALIDATION_ERROR",
        "Dữ liệu đầu vào không hợp lệ.",
        details
      );
    }

    const permErr = await checkPermissionList(body.permissions);
    if (permErr) {
      return fail(
        res,
        permErr.status,
        permErr.code,
        permErr.message,
        permErr.details
      );
    }

    if (req.role.isSystem) {
      return fail(
        res,
        409,
        "SYSTEM_ROLE_PROTECTED",
        "Không thể thay đổi bộ quyền của vai trò hệ thống."
      );
    }

    const oldSet = new Set(req.role.permissions);
    const newSet = new Set(body.permissions);
    const changed = [
      ...body.permissions.filter((p) => !oldSet.has(p)),
      ...req.role.permissions.filter((p) => !newSet.has(p)),
    ];
    const missing = missingPermissions(changed, req.permissions);
    if (missing.length) {
      return fail(
        res,
        403,
        "PRIVILEGE_ESCALATION",
        `Không thể thêm/bớt quyền bạn không sở hữu: ${missing.join(", ")}.`
      );
    }

    req.role.permissions = [...newSet];
    await req.role.save();
    const count = await countUsers(req.role._id);
    res.json(roleView(req.role, count));
  }
);

module.exports = router;
