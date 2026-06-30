# usegoodai Caddy CORS 配置

## 结论

如果 usegoodai 是给客户作为 OpenAI 兼容 API 使用，客户可能从自己的网页、本地项目、Vercel、Cloudflare Pages 或其他服务器调用，那么应该开放 CORS。

CORS 不是鉴权机制。鉴权仍然依赖 `Authorization: Bearer <API_KEY>`、额度、限速、日志和封禁。公开 API 不应依赖 CORS 做安全边界。

适合开放 CORS 的前提：

- API 使用 `Authorization: Bearer <API_KEY>` 鉴权。
- 不使用 Cookie / Session 做 API 鉴权。
- 后台有 API Key、额度、限速、日志或封禁能力。
- 接受客户前端直连时，客户自己的 key 会暴露在浏览器环境中。

不建议开放 CORS 的情况：

- 这是只给自己使用的私有 API。
- API 使用 Cookie 鉴权。
- 没有额度、限速或 key 禁用能力。

## 最终 Caddy 配置

把 `/etc/caddy/Caddyfile` 里原来的：

```caddyfile
api.usegoodai.com, www.usegoodai.com {
        reverse_proxy 127.0.0.1:8080
}
```

替换成：

```caddyfile
api.usegoodai.com, www.usegoodai.com {
        @preflight method OPTIONS

        header {
                Access-Control-Allow-Origin "*"
                Access-Control-Allow-Methods "GET, POST, PUT, PATCH, DELETE, OPTIONS"
                Access-Control-Allow-Headers "Authorization, Content-Type, Accept, Origin"
                Access-Control-Max-Age "86400"
                Vary "Origin"
        }

        respond @preflight 204

        reverse_proxy 127.0.0.1:8080
}
```

注意：使用 `Access-Control-Allow-Origin "*"` 时，不要同时启用 `Access-Control-Allow-Credentials: true`。

## 一口气执行命令

SSH 登录服务器后执行：

```bash
sudo cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.bak.$(date +%Y%m%d%H%M%S)
```

把最终配置先写到临时文件：

```bash
cat > /tmp/usegoodai-caddy-block.txt <<'EOF'
api.usegoodai.com, www.usegoodai.com {
        @preflight method OPTIONS

        header {
                Access-Control-Allow-Origin "*"
                Access-Control-Allow-Methods "GET, POST, PUT, PATCH, DELETE, OPTIONS"
                Access-Control-Allow-Headers "Authorization, Content-Type, Accept, Origin"
                Access-Control-Max-Age "86400"
                Vary "Origin"
        }

        respond @preflight 204

        reverse_proxy 127.0.0.1:8080
}
EOF
```

查看临时文件，确认内容：

```bash
cat /tmp/usegoodai-caddy-block.txt
```

编辑正式配置：

```bash
sudo nano /etc/caddy/Caddyfile
```

把原来的 `api.usegoodai.com, www.usegoodai.com { ... }` 站点块替换成 `/tmp/usegoodai-caddy-block.txt` 里的内容。

检查配置：

```bash
sudo caddy validate --config /etc/caddy/Caddyfile
```

只有 validate 成功后，再重载 Caddy：

```bash
sudo systemctl reload caddy
```

验证模型接口预检：

```bash
curl -i -X OPTIONS 'https://api.usegoodai.com/v1/models' \
  -H 'Origin: http://localhost:3010' \
  -H 'Access-Control-Request-Method: GET' \
  -H 'Access-Control-Request-Headers: authorization,content-type'
```

验证生图接口预检：

```bash
curl -i -X OPTIONS 'https://api.usegoodai.com/v1/images/generations' \
  -H 'Origin: http://localhost:3010' \
  -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: authorization,content-type'
```

成功时应看到：

```http
HTTP/2 204
Access-Control-Allow-Origin: *
Access-Control-Allow-Methods: GET, POST, PUT, PATCH, DELETE, OPTIONS
Access-Control-Allow-Headers: Authorization, Content-Type, Accept, Origin
```

## 回滚

列出备份：

```bash
ls -lt /etc/caddy/Caddyfile.bak.*
```

恢复最近一个备份：

```bash
sudo cp $(ls -t /etc/caddy/Caddyfile.bak.* | head -n 1) /etc/caddy/Caddyfile
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

