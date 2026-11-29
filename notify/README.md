# pi-notify

把 Pendant 的 hook 事件转成 gotify 推送的命令行小程序。

这是 **Pendant（VS Code 扩展）的配套可执行文件**，不是 pi 扩展：它不由 pi 注册，pi 也不会调用它。Pendant 在编辑器里触发通知事件时，把它当作普通子进程启动，并通过环境变量传入事件信息。

## 工作方式

1. Pendant 按 `pendant.notifications.customHook` 启动 `pi-notify`，注入下面几个环境变量。
2. `pi-notify` 读取环境变量，并从 pi 的 session JSONL 里取出工作目录，得到项目名。
3. 以 `POST <url>/message` 推送消息，token 放在 `X-Gotify-Key` 请求头里（不放在 URL 里，避免进入代理和访问日志）。

| 环境变量               | 用途                                                   |
| ---------------------- | ------------------------------------------------------ |
| `PENDANT_EVENT`        | 事件名，作为消息正文开头                               |
| `PENDANT_TITLE`        | 标题备选值                                             |
| `PENDANT_SESSION_NAME` | 会话名，优先作为标题                                   |
| `PENDANT_SESSION_PATH` | pi session JSONL 路径，从中读取 `session` 记录的 `cwd` |

标题取 `PENDANT_SESSION_NAME` → `PENDANT_TITLE` → `Pendant`；正文是 `<事件> · <项目目录名>`。`PENDANT_EVENT` 和 `PENDANT_SESSION_PATH` 都没有时拒绝发送，避免推一条空通知。

## 参数

| 参数        | 说明                                                |
| ----------- | --------------------------------------------------- |
| `-url`      | gotify 地址，如 `https://gotify.example.com`，必填  |
| `-token`    | gotify token，放在 `X-Gotify-Key` 头里，必填        |
| `-appid`    | gotify application id（数字），仅 client token 需要 |
| `-no-proxy` | 忽略 `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`      |

默认沿用环境里的代理设置（和 `http.DefaultClient` 一致）；编辑器进程常带着失效的代理变量，这种情况下加 `-no-proxy`。

## token 的两种用法

gotify 3 的 token 带前缀标识，两者不能混用：

- **application token（`gtfya.` 开头）**：只给 `-token`。gotify 直接从 token 确定是哪个应用，不需要 `-appid`。
- **client token（`gtfyc.` 开头）**：必须同时给 `-appid <数字>`，因为 client token 认证出的是用户，gotify 需要知道以哪个应用的身份发消息，否则返回 `400 appid is required when not authenticating with an application token`。

`appid` 是该 client token 所属用户名下某个应用的自增 ID：可以在 gotify WebUI 的 apps 页面看到，也可以用 client token 查：

```bash
curl -s -H "X-Gotify-Key: <client token>" https://gotify.example.com/application
```

返回里每项的 `id` 就是 `-appid` 的值。不要用 `/client:enhance` 生成的带时效签名的 token，它会过期，不适合写进静态配置。

## 配置示例

VS Code 的 `settings.json`：

```json
{
  "pendant.notifications.customHook": "/home/user/.local/bin/pi-notify -url https://gotify.example.com -token gtfya.xxxxxxxx"
}
```

用 client token 时：

```json
{
  "pendant.notifications.customHook": "/home/user/.local/bin/pi-notify -url https://gotify.example.com -token gtfyc.xxxxxxxx -appid 3"
}
```

## 构建与安装

```bash
cd notify
go build -o pi-notify .
install -m 755 pi-notify ~/.local/bin/pi-notify
```

`notify/pi-notify` 是被 gitignore 的构建产物；hook 里写安装后的路径（或 PATH 中的名字），改完代码记得重新构建并覆盖安装。

## 常见错误

| 错误                                                                          | 原因                                              |
| ----------------------------------------------------------------------------- | ------------------------------------------------- |
| `401 ... you need to provide a valid access token ...`                        | token 无效、被截断，或 header 没有发出去          |
| `400 ... appid is required when not authenticating with an application token` | 用了 client token 但没给 `-appid`                 |
| `400 ... appid not found`                                                     | `appid` 不存在，或对应的应用不属于该 token 的用户 |
| `no PENDANT_* environment variables set ...`                                  | 不是由 Pendant 的 hook 启动的                     |

失败时错误写入 stderr 并以非零码退出，Pendant 会把它报告为 hook 失败。
