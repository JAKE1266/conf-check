# conf-check

> 零依赖的多格式配置检查器 —— **YAML / TOML / JSON / .env / INI 统一解析**,校验、按路径取值、跨格式语义对比、配置体检。

![Node](https://img.shields.io/badge/node-%E2%89%A518-brightgreen)
![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)

## 为什么需要它

配置文件散落在各种语法里:`docker-compose.yml`、`pyproject.toml`、`package.json`、`.env`、`.ini`。
想知道"这两份配置到底差在哪",或者"这个 YAML 的缩进是不是错了",通常得开编辑器、装插件、逐个格式找工具。

`conf-check` 把它们读进**同一个值模型**,于是:

- 一条命令校验任意格式的语法,报错带**行号和列号**
- **跨格式对比**——`base.yaml` 与 `prod.toml` 直接比,不用先转格式
- 按路径取值,支持数组下标和通配符
- 体检出那些真正会咬人的问题:字符串数字、明文密钥、URL 里内嵌的密码

零第三方运行时依赖,`node cli.js` 直接跑。

## 快速开始

```bash
git clone https://github.com/JAKE1266/conf-check.git
cd conf-check
node cli.js --help

# 或全局安装
npm install -g .
conf-check check config.yaml
```

## 命令

### `check` —— 校验语法

```bash
$ conf-check check config.yaml app.toml settings.json
✓ config.yaml  [yaml]  13 个叶子键
  顶层: name, version, server, database, features
✓ app.toml  [toml]  6 个叶子键
  顶层: server
✗ settings.json
  Expected ',' or '}' after property value (line 3, column 12)

2/3 通过
```

### `get` —— 按路径取值

```bash
$ conf-check get config.yaml server.port
8080

$ conf-check get config.yaml server.tls.certs[1]
/etc/ssl/b.pem

$ conf-check get config.yaml database.pool
{
  "min": 2,
  "max": 20
}

# 通配符
$ conf-check get config.yaml 'server.tls.certs[*]'
```

路径语法:`a.b.c`、`a[0].b`、`a[*].b`、`a["含点的键"]`。

### `diff` —— 跨格式语义对比

```bash
$ conf-check diff base.yaml prod.toml
~ server.port: 8080 -> 9090
~ version: "1.4.2" -> "1.4.3"
- database: {"url":"postgres://...","pool":{"min":2,"max":20}}
- server.tls.certs[1]: "/etc/ssl/b.pem"

2 处修改, 0 处新增, 2 处删除
```

对比是**语义级**的:同样的结构在不同语法下写法不同(TOML 的 `[server.tls]` 与 YAML 的 `server: {tls:}`)也能正确配对。
类型严格区分——`8080` 与 `"8080"` 算作一处修改。

### `lint` —— 配置体检

```bash
$ conf-check lint .env
! [secret-inline] .env:API_KEY
   敏感字段含较长明文值,建议改用环境变量
! [url-credentials] .env:DB_URL
   URL 中内嵌了用户名密码,建议拆成独立字段或环境变量

0 个错误, 2 个警告, 0 条提示
```

内置规则:

| 规则 | 级别 | 说明 |
|---|---|---|
| `secret-inline` | error / warning | 敏感字段里有真实密钥(识别 `sk-`、`ghp_`、`AKIA`、`xoxb-`、私钥头) |
| `url-credentials` | warning | URL 内嵌 `user:pass@` |
| `numeric-string` | warning | `port: "8080"` 这类本该是数字的字符串 |
| `non-finite` | warning | `Infinity`/`NaN`,序列化到 JSON 会变成 `null` |
| `secret-placeholder` | info | 敏感字段仍为空或占位符 |

## 支持的格式

| 格式 | 扩展名 | 覆盖范围 |
|---|---|---|
| YAML | `.yaml` `.yml` | 块/流式集合、锚点别名、合并键、块标量、多文档 |
| TOML | `.toml` | 表、数组表、点分键、内联表、多行字符串、数字全形态 |
| JSON | `.json` | 标准 JSON |
| JSONC | `.jsonc` | 带 `//` 与 `/* */` 注释的 JSON |
| .env | `.env` | `KEY=value`、`export`、引号、注释 |
| INI | `.ini` `.cfg` `.conf` | 节、键值 |

## 作为库使用

```js
import { parseConfig, detectFormat } from 'conf-check';
import { getPath, diffConfig, lintConfig } from 'conf-check/structure';
import { parseYaml } from 'conf-check/yaml';

const format = detectFormat('config.yaml', text);
const cfg = parseConfig(text, { format });
console.log(getPath(cfg, 'server.port'));   // { found: true, value: 8080 }
console.log(diffConfig(base, prod));        // { added, removed, changed }
console.log(lintConfig(cfg, { file }));     // findings[]
```

## 设计取舍

**YAML 是有意做的子集,不是完整实现。** 它覆盖配置文件里真实出现的东西,遇到不支持的语法会**明确报错**,而不是猜一个结果。目前不支持:复杂键(`? key`)、制表符缩进(明确报错并提示改用空格)、重复键默认报错(可 `allowDuplicateKeys` 打开)。

**不做 YAML 1.1 的"挪威问题"。** `no` / `yes` / `on` / `off` 一律是字符串,不是布尔值——把国家代码 `NO` 变成 `false` 是 YAML 1.1 的著名坑,1.2 核心 schema 已修正。

**TOML 日期时间保留为 ISO 字符串**,不转成 `Date` 对象。配置对比应该比文本,而不是比时间戳。

**原型污染已堵住。** 任何格式里出现 `__proto__` 都写成普通自有属性,不会改写对象原型。

**数组顺序有意义。** `[1,2]` 与 `[2,1]` 报两处修改,而不是"无变化"——配置里的顺序经常真的重要。

## 退出码

| 码 | 含义 |
|---|---|
| 0 | 成功 |
| 1 | 发现问题(语法错误 / lint 有 error / `--strict` 下有 warning) |
| 2 | 用法错误或无法读取文件 |

`diff` 是查询而非检查,有差异也返回 0。

## 文件结构

```
conf-check/
├── cli.js              命令行入口(参数解析、输出、退出码)
├── lib/
│   ├── yaml.js         YAML 子集解析器(自研,含错误定位)
│   ├── formats.js      JSON/JSONC/TOML/.env/INI 读取器 + 格式探测
│   └── structure.js    路径取值、扁平化、语义 diff、lint 规则
└── test/
    ├── yaml.test.mjs       30 项
    ├── formats.test.mjs    21 项
    ├── structure.test.mjs  22 项
    ├── cli.test.mjs        24 项(真实进程 E2E)
    └── run.mjs             汇总运行器
```

## 测试

```bash
npm test
```

97 项测试,含 24 项真实进程 E2E(临时目录夹具,断言退出码与输出)。

## License

MIT
