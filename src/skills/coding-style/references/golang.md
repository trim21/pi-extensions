# Go 编码风格

`coding-style` 的 Go reference：语言无关的原则与"为什么"见 `../SKILL.md`，章节序号与本文件对应；本文件只放 Go 侧的具体写法。

> 状态：骨架，细则待补充。计划覆盖（与 shared 章节对应）：
>
> 1. 函数边界容器：struct（构造函数 `NewXxx`、值 vs 指针接收者对数据流的影响、不用 `map[string]any` / `any` 穿函数边界）。
> 2. 边界校验与"构造即合法"：构造时返回 error、枚举用自定义类型 + 受限常量集合（`type Side string` + `SideBuy`/`SideSell`）。
> 3. JSON 反序列化分两层：`encoding/json` 的原始 struct（tag 忠实镜像外部形状）→ 内部 struct 转换，或第三方校验库选型。
> 4. 公共 API："accept interfaces, return structs"——参数收小接口，返回具体 struct。

---

## 5. 时间戳：API 用 `time.Time`，数据库用原生时间类型

### 要解决的问题

把时间戳存成 int64 epoch 或普通文本，会把时区处理和格式细节散落到每一层：

- 读出来的值不知道是 UTC 还是本地时间，调用方到处手写 `time.Unix(...).UTC()`，漏一处就出现偏移。
- SQLite 没有真正的时区类型；如果写入格式不固定（例如 `time.Time.String()` 带本地时区偏置和 `m=+...` 单调时钟后缀），`WHERE ts <= ?`、`ORDER BY ts` 的文本比较结果会与真实时间顺序不一致。
- 业务代码只关心"时间点正确"，不应该在每次读写时操心数据库内部怎么表达时区。

目标：API 边界对时区无感，时间点在读写往返后保持不变；数据库尽量使用原生时间类型。

### 预期的 API 模式

- 领域结构体和存储接口的时间字段一律用 `time.Time`，不用 int64 epoch，也不用 string。
- 写入侧：调用方可以传入任意时区的 `time.Time`（例如东八区时间），不需要手动 `.UTC()`，也不要求应用层统一归一到 UTC。
- 读取侧：返回值的 `Location()` 可以是任意时区，但必须与写入时表示同一个绝对时间点，即 `got.Equal(want) == true`。需要按某时区展示时，由调用方显式 `.In(loc)` 或格式化。
- 存储层负责数据库表达与 `time.Time` 之间的边界转换，由 ORM / 驱动完成，业务代码不写时区转换。
- 测试至少覆盖：写入非 UTC 时区的时间后读出，`Equal` 成立；SQLite 下比较查询和排序结果与时间先后一致。

### 方案一：Go 应用使用 Ent ORM

只有使用 Ent ORM 时，才采用这里的 ent schema 与连接配置写法。

ent schema 的时间字段全部声明为 `field.Time`：

```go
func (Repo) Fields() []ent.Field {
	return []ent.Field{
		field.Time("created_at").Default(time.Now),
		field.Time("updated_at").UpdateDefault(time.Now),
	}
}
```

- PostgreSQL：ent 的 `field.Time` 默认映射为原生 `timestamptz`（`timestamp with time zone`），不要改成 int64，也不要改成不带时区的 `timestamp` 再在应用层强行转 UTC。连接 DSN 不需要加 `timezone=UTC`，保持用户原有的 PostgreSQL DSN。
- SQLite（`modernc.org/sqlite`）：`field.Time` 映射为 `datetime` 列，但必须在构造 DSN 时由 `store.Open` 统一覆盖驱动参数：
  - `_timezone=UTC`：驱动写入时把 `time.Time` 转换到 UTC 再格式化，读取时把不带时区的字符串按 UTC 解析。
  - `_time_format=sqlite`：固定写入格式。不要省略这个参数，默认的 `time.Time.String()` 格式不统一，会破坏比较、排序和相等性判断。
- DSN 原本由应用解析用户输入构造，直接在 `url.Values` 上 `Set` 覆盖即可，不要信任用户已经传了正确参数：

```go
u, err := url.Parse(dsn)
if err != nil {
	return nil, err
}
q := u.Query()
q.Set("_timezone", "UTC")
q.Set("_time_format", "sqlite")
u.RawQuery = q.Encode()
```

- 业务代码和 store 层读写 `time.Time` 时不要再手动 `.UTC()`；只有展示时才由调用方 `.In(loc)`。
- 如果旧库使用 int64 epoch，只做一次性迁移，把旧值用 `time.Unix(sec, nsec)` 转成 `time.Time` 写入新 schema；新 schema 不再保留 int64 时间列，旧数据兼容转换只放在迁移或反序列化边界。

### 方案二：不使用 Ent，只用 SQLite

不用 Ent、直接使用 `database/sql` 加 SQLite 时，同样让 Go 类型与驱动时间处理形成闭环：

- 建表时时间列声明为 `DATETIME`（`TIMESTAMP` 也可以），不要声明为 `TEXT` 或 `INTEGER`。`modernc.org/sqlite` 只对声明为 `DATE` / `DATETIME` / `TIME` / `TIMESTAMP` 的列自动把值解析成 `time.Time`；`TEXT` 会得到 string，`INTEGER` 会得到 int64，除非额外开启 `_texttotime` / `_inttotime` 兼容开关。不要依赖这些开关去补救错误的列类型。

```sql
CREATE TABLE IF NOT EXISTS jobs (
	id            INTEGER PRIMARY KEY AUTOINCREMENT,
	discovered_at DATETIME NOT NULL,
	updated_at    DATETIME NOT NULL
);
```

- Go 结构体字段直接声明为 `time.Time`，插入和 `Scan` 都直接使用 `time.Time`，不要转成 epoch 秒或自己格式化字符串。
- 连接 DSN 同样由应用统一构造并覆盖 `_timezone=UTC&_time_format=sqlite`：

```go
q.Set("_timezone", "UTC")
q.Set("_time_format", "sqlite")
```

- `_time_format=sqlite` 让所有写入值使用同一种带时区的固定格式；配合 `_timezone=UTC` 后，文本的字典序与时间顺序一致，`WHERE updated_at <= ?` 和 `ORDER BY updated_at` 可以直接按时间排序，绑定 `time.Time` 参数也与写入值匹配。
- 旧库若为 int64 epoch 列，在迁移时一次性转换为 `time.Time` 写入新的 `DATETIME` 列；新表不再使用 int64 表达时间。
