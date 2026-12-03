const Role = require("../models/Role");
const User = require("../models/User");

/**
 * Trả về danh sách các mã quyền trong `codes` mà `myPermissions` KHÔNG có (BR-02).
 */
const missingPermissions = (codes, myPermissions) =>
  [...new Set(codes)].filter((c) => !myPermissions.has(c));

/**
 * Kiểm tra user có phải là super-admin active cuối cùng trong hệ thống không (BR-04).
 */
async function isLastSuperAdmin(user) {
  const sa = await Role.findOne({ code: "super-admin" });
  if (!sa || !user.roles.some((r) => String(r._id || r) === String(sa._id))) {
    return false;
  }
  const others = await User.countDocuments({
    _id: { $ne: user._id },
    status: "active",
    roles: sa._id,
  });
  return others === 0;
}

module.exports = { missingPermissions, isLastSuperAdmin };
