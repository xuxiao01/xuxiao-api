# 面经台本地验证与上线边界

## 模块和管理员

```sh
pnpm prisma:generate
pnpm build
pnpm dev:mianjing
```

`APP_MODULES=mianjing` 单独启用面经，同时复用注册现有 `/api/auth` 路由。与 weekly-lab 一起启用时由原模块注册认证，不重复挂载。`APP_MODULES=all` 包含面经；crush-date 单独运行不依赖新增管理员配置。

设置服务端 `MIANJING_ADMIN_USER_ID` 为现有 User.id，不能填邮箱，不能放入前端 VITE 环境变量。留空则普通账号均不能进入，不自动创建账号或把第一个注册者设为管理员。管理员仍使用现有 DATABASE_URL、JWT_SECRET 和 JWT_EXPIRES_IN，不修改账号密码。

本次管理员 ID 为 2。另需配置 MIANJING_GUEST_JWT_SECRET：至少 32 字符的独立随机密钥，不得与 JWT_SECRET 相同。缺失时游客入口返回 503，但不影响其他产品。游客 Token 仅面经可用，一小时有效。

## 数据库变更

初始题库迁移为 `20261102000000_add_mianjing`。个人数据迁移 `20261206000000_add_mianjing_personal_data` 创建五张新表，在一个 PostgreSQL DDL 事务中添加约束和索引。多任务迁移 `20261206010000_add_focus_allocations` 为专注记录添加 `allocations` 字段。子任务迁移 `20261207000000_add_focus_subtasks` 增加任务自关联和专注记录的父任务快照。迁移文件位于 `prisma/migrations`，均无业务种子数据。

做题本迁移 `20261217000000_notebook_problem_tags` 在事务中添加可空的 `leetcode_number` 和有序关联表 `mianjing_notebook_problem_types`。已有单类型保留并写入第一位。历史编号只在迁移时根据标题开头的题号或明确的力扣标记推断一次，冲突或无依据的留空，保留原标题、刷题进度和顺序。先部署后端，确认健康检查包含 `notebook-tags-v1` 后再发布前端。可在测试题本中验证修改、清空和刷新后仍保留手动选择。

备忘录迁移 `20261215000000_add_mianjing_memos` 在事务中新增 `mianjing_memos` 和三个查询索引。每张便签一行，按 `user_id` 关联现有用户，删除账号时级联删除。标题、颜色、模式和各行文字与勾选状态都保存在 `content JSONB`。不写入示例或历史便签，不修改专注、做题本或其他产品的数据。

发布时先备份，按面经独立部署流程应用已批准迁移。检查 `GET /api/mianjing/health` 含 `memos-v1`，用管理员账号验证 `GET /api/mianjing/memos`，确认游客访问返回 403。若需回滚，切回上一版服务，保留新增表与其中数据。详见[备忘录联调说明](../api.md#x²-备忘录)。

实现阶段只生成迁移文件和 Prisma Client，不执行生产迁移。上线前需确认数据库、管理员账号和当前全部待执行迁移，特别是仓库中其他产品尚未提交的迁移；备份数据库后，再由部署阶段应用审核过的迁移。不要为上线执行 `prisma migrate dev` 或 reset。

## 测试

```sh
pnpm test
pnpm test:mianjing
pnpm build
```

真实接口测试使用编译后的 Express 服务及真实 PostgreSQL，不 mock 数据仓储。必须手动指定独立空测试库，要求主机为 localhost / 127.0.0.1、数据库名以 `_test` 结尾，且 public 没有现有表；不读取现有 .env 的数据库地址执行测试写入。

```sh
MIANJING_TEST_DATABASE_URL='postgresql://postgres@127.0.0.1:5432/mianjing_api_test' pnpm test:mianjing:integration
```

测试仅在该空库创建既有用户表的测试结构、应用面经迁移，结束后清理本套测试创建的对象；未配置变量时跳过，不自动创建数据库。不应指向任何开发或生产业务库。

覆盖：真实账号登录、游客只读、无管理员配置、来源完整性、数组去重、同公司独立计次、字面搜索及排序分页、超大内容、并发追加、总次数上下限、公司更名互换及停用、直接删除、数据库触发错误时整体回滚。

## 前端接入与发布边界

前端开发时用 `API_PROXY_TARGET` 指向独立本地后端。使用测试账号联调时，将 `MIANJING_ADMIN_USER_ID` 指向测试账号的 ID。题本、题目类型、任务和完成记录从空库开始；原有浏览器数据从游客模式查看。

获得发布确认后，先上线已审核的独立后端迁移，再确认健康接口具备 `personal-data-v1`、`focus-allocations-v1` 和 `focus-subtasks-v1`、管理员能读取个人数据、游客能读共享题库。通过后才发布前端。
