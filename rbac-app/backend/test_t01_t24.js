const crypto = require("crypto");

process.env.JWT_SECRET = crypto.randomBytes(32).toString("hex");
process.env.ACCESS_TOKEN_TTL = "3600";
process.env.CORS_ORIGINS = "http://127.0.0.1:5500,http://localhost:5500";
const TEST_PASS = `T3st@${crypto.randomBytes(4).toString("hex")}!`;

const http = require("http");
const assert = require("assert");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const app = require("./server");
const { seedDatabase } = require("./seed");
const Role = require("./models/Role");
const User = require("./models/User");

let server;
let baseUrl;

async function req(method, path, { token, body, rawBody, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body !== undefined || rawBody !== undefined
        ? { "Content-Type": "application/json" }
        : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: rawBody !== undefined ? rawBody : body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, headers: res.headers, body: json };
}

async function login(email, password) {
  const res = await req("POST", "/api/v1/auth/tokens", {
    body: { grantType: "password", email, password },
  });
  assert.strictEqual(res.status, 200, `Login failed for ${email}: ${JSON.stringify(res.body)}`);
  return res.body.accessToken;
}

async function run() {
  const mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await seedDatabase(TEST_PASS);

  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}`;

  const saToken = await login("20235321@sis.hust.edu.vn", TEST_PASS);
  const umToken = await login("gv.manager@hust.edu.vn", TEST_PASS);
  const audToken = await login("gv.auditor@hust.edu.vn", TEST_PASS);
  const memToken = await login("gv.member@hust.edu.vn", TEST_PASS);

  const saRole = await Role.findOne({ code: "super-admin" });
  const audRole = await Role.findOne({ code: "auditor" });
  const memRole = await Role.findOne({ code: "member" });
  const troGiangRole = await Role.findOne({ code: "tro-giang" });
  const umUser = await User.findOne({ email: "gv.manager@hust.edu.vn" });

  // T01: GET /users without token -> 401 UNAUTHENTICATED
  let r = await req("GET", "/api/v1/users");
  assert.strictEqual(r.status, 401);
  assert.strictEqual(r.body.error.code, "UNAUTHENTICATED");

  // T02: GET /users with member -> 403 FORBIDDEN
  r = await req("GET", "/api/v1/users", { token: memToken });
  assert.strictEqual(r.status, 403);
  assert.strictEqual(r.body.error.code, "FORBIDDEN");

  // T03: GET /users?page=2&limit=3&sort=fullName with auditor -> 200, meta đúng
  r = await req("GET", "/api/v1/users?page=2&limit=3&sort=fullName", { token: audToken });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.meta.page, 2);
  assert.strictEqual(r.body.meta.limit, 3);
  assert.strictEqual(r.body.data.length, 3);

  // T04: GET /users?q=nguyen&status=active with auditor -> 200, chỉ bản ghi khớp
  r = await req("GET", "/api/v1/users?q=nguyen&status=active", { token: audToken });
  assert.strictEqual(r.status, 200);
  assert(r.body.data.length >= 1);
  assert(r.body.data.every((u) => u.status === "active"));

  // T05: GET /users?limit=500 with auditor -> 400 INVALID_QUERY_PARAMETER
  r = await req("GET", "/api/v1/users?limit=500", { token: audToken });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.body.error.code, "INVALID_QUERY_PARAMETER");

  // T06: POST /users hợp lệ with user-manager -> 201, có Location, không có passwordHash
  r = await req("POST", "/api/v1/users", {
    token: umToken,
    body: {
      email: "test.new@sis.hust.edu.vn",
      fullName: "Nguyễn Văn Test",
      phone: "+84988777666",
      password: TEST_PASS,
      roleIds: [String(memRole._id)],
    },
  });
  assert.strictEqual(r.status, 201);
  assert(r.headers.get("location"));
  assert.strictEqual(r.body.passwordHash, undefined);
  const createdUserId = r.body.id;

  // T07: POST /users trùng email -> 409 EMAIL_ALREADY_EXISTS
  r = await req("POST", "/api/v1/users", {
    token: umToken,
    body: {
      email: "test.new@sis.hust.edu.vn",
      fullName: "Trùng Email",
      password: TEST_PASS,
    },
  });
  assert.strictEqual(r.status, 409);
  assert.strictEqual(r.body.error.code, "EMAIL_ALREADY_EXISTS");

  // T08: POST /users mật khẩu 123 -> 400, issue: WEAK_PASSWORD
  r = await req("POST", "/api/v1/users", {
    token: umToken,
    body: {
      email: "weak.pw@sis.hust.edu.vn",
      fullName: "Weak Pw",
      password: "123",
    },
  });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.body.error.code, "VALIDATION_ERROR");
  assert(r.body.error.details.some((d) => d.issue === "WEAK_PASSWORD"));

  // T09: POST /users kèm roleIds: [<super-admin>] with user-manager -> 403 PRIVILEGE_ESCALATION
  r = await req("POST", "/api/v1/users", {
    token: umToken,
    body: {
      email: "esc@sis.hust.edu.vn",
      fullName: "Escalation",
      password: TEST_PASS,
      roleIds: [String(saRole._id)],
    },
  });
  assert.strictEqual(r.status, 403);
  assert.strictEqual(r.body.error.code, "PRIVILEGE_ESCALATION");

  // T10: PATCH /users/:id { "phone": "+84911222333" } -> 200, các trường khác giữ nguyên
  r = await req("PATCH", `/api/v1/users/${createdUserId}`, {
    token: umToken,
    body: { phone: "+84911222333" },
  });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.phone, "+84911222333");
  assert.strictEqual(r.body.fullName, "Nguyễn Văn Test");

  // T11: PATCH /users/:id { "roles": [...] } -> 400 FIELD_NOT_ALLOWED
  r = await req("PATCH", `/api/v1/users/${createdUserId}`, {
    token: umToken,
    body: { roles: [String(saRole._id)] },
  });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.body.error.code, "VALIDATION_ERROR");
  assert(r.body.error.details.some((d) => d.issue === "FIELD_NOT_ALLOWED"));

  // T12: PATCH /users/<chính mình> { "status": "locked" } -> 403 SELF_ACTION_FORBIDDEN
  r = await req("PATCH", `/api/v1/users/${umUser._id}`, {
    token: umToken,
    body: { status: "locked" },
  });
  assert.strictEqual(r.status, 403);
  assert.strictEqual(r.body.error.code, "SELF_ACTION_FORBIDDEN");

  // T13: PUT /users/:id/roles/<auditor> gọi 2 lần -> 204, 204; vai trò không bị trùng
  r = await req("PUT", `/api/v1/users/${createdUserId}/roles/${audRole._id}`, { token: umToken });
  assert.strictEqual(r.status, 204);
  r = await req("PUT", `/api/v1/users/${createdUserId}/roles/${audRole._id}`, { token: umToken });
  assert.strictEqual(r.status, 204);
  const checkRoles = await req("GET", `/api/v1/users/${createdUserId}/roles`, { token: umToken });
  assert.strictEqual(checkRoles.body.data.filter((x) => x.code === "auditor").length, 1);

  // T14: PUT /users/:id/roles/<super-admin> with user-manager -> 403 PRIVILEGE_ESCALATION
  r = await req("PUT", `/api/v1/users/${createdUserId}/roles/${saRole._id}`, { token: umToken });
  assert.strictEqual(r.status, 403);
  assert.strictEqual(r.body.error.code, "PRIVILEGE_ESCALATION");

  // T15: Gỡ user-manager của A (bằng token super-admin), rồi A gọi GET /users bằng token cũ -> 403 ngay lập tức
  const umRole = await Role.findOne({ code: "user-manager" });
  const aUser = await User.findOne({ email: "20235001@sis.hust.edu.vn" });
  const aToken = await login("20235001@sis.hust.edu.vn", TEST_PASS);
  r = await req("DELETE", `/api/v1/users/${aUser._id}/roles/${umRole._id}`, { token: saToken });
  assert.strictEqual(r.status, 204);
  r = await req("GET", "/api/v1/users", { token: aToken });
  assert.strictEqual(r.status, 403);
  assert.strictEqual(r.body.error.code, "FORBIDDEN");

  // T16: DELETE /users/:id with user-manager -> 403 FORBIDDEN
  r = await req("DELETE", `/api/v1/users/${createdUserId}`, { token: umToken });
  assert.strictEqual(r.status, 403);
  assert.strictEqual(r.body.error.code, "FORBIDDEN");

  // T17: DELETE /users/:id with super-admin -> 204; sau đó GET -> 404, đăng nhập -> 401
  r = await req("DELETE", `/api/v1/users/${createdUserId}`, { token: saToken });
  assert.strictEqual(r.status, 204);
  r = await req("GET", `/api/v1/users/${createdUserId}`, { token: saToken });
  assert.strictEqual(r.status, 404);
  r = await req("POST", "/api/v1/auth/tokens", {
    body: { grantType: "password", email: "test.new@sis.hust.edu.vn", password: TEST_PASS },
  });
  assert.strictEqual(r.status, 401);

  // T18: GET /users/abc with super-admin -> 404 USER_NOT_FOUND
  r = await req("GET", "/api/v1/users/abc", { token: saToken });
  assert.strictEqual(r.status, 404);
  assert.strictEqual(r.body.error.code, "USER_NOT_FOUND");

  // T19: POST /roles mã trùng -> 409 ROLE_CODE_EXISTS
  r = await req("POST", "/api/v1/roles", {
    token: saToken,
    body: { code: "tro-giang", name: "Trùng mã", permissions: ["users:read"] },
  });
  assert.strictEqual(r.status, 409);
  assert.strictEqual(r.body.error.code, "ROLE_CODE_EXISTS");

  // T20: PUT /roles/<member>/permissions -> 409 SYSTEM_ROLE_PROTECTED
  r = await req("PUT", `/api/v1/roles/${memRole._id}/permissions`, {
    token: saToken,
    body: { permissions: ["users:read"] },
  });
  assert.strictEqual(r.status, 409);
  assert.strictEqual(r.body.error.code, "SYSTEM_ROLE_PROTECTED");

  // T21: DELETE /roles/<role đang dùng> -> 409 ROLE_IN_USE
  r = await req("DELETE", `/api/v1/roles/${troGiangRole._id}`, { token: saToken });
  assert.strictEqual(r.status, 409);
  assert.strictEqual(r.body.error.code, "ROLE_IN_USE");

  // T22: PUT /roles/:id/permissions có "users:fly" -> 400 PERMISSION_NOT_FOUND
  r = await req("PUT", `/api/v1/roles/${troGiangRole._id}/permissions`, {
    token: saToken,
    body: { permissions: ["users:fly"] },
  });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.body.error.code, "PERMISSION_NOT_FOUND");

  // T23: Gửi kèm header tự đặt X-User-Role: admin với token member -> vẫn 403
  r = await req("GET", "/api/v1/users", {
    token: memToken,
    headers: { "X-User-Role": "admin" },
  });
  assert.strictEqual(r.status, 403);
  assert.strictEqual(r.body.error.code, "FORBIDDEN");

  // T24: POST /users body là JSON hỏng -> 400 MALFORMED_JSON
  r = await req("POST", "/api/v1/users", {
    token: umToken,
    rawBody: "{ invalid json",
  });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.body.error.code, "MALFORMED_JSON");

  console.log("ALL 24 TEST CASES (T01-T24) PASSED!");
  await mongoose.disconnect();
  server.close();
  await mongod.stop();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
