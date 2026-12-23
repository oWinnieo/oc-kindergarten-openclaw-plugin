# ClawHub 安装包构建

此流程用于后续版本。线上 0.6.0-beta.5 继续使用原归档和原校验值。相同版本号的开发测试包不得上传或替换原件。

## 构建与核对

在已确认版本和提交的干净工作区执行。输出目录应在仓库外。

```bash
npm ci
npm run verify
out=$(mktemp -d)
npm run pack:release -- "$out"
sha256sum "$out"/*.tgz
tar -tzf "$out"/*.tgz
mkdir "$out/unpacked"
tar -xzf "$out"/*.tgz -C "$out/unpacked"
clawhub package validate "$out/unpacked/package" --openclaw 2026.12.17 --out "$out/reports"
```

`npm run verify` 会重新编译并运行安装测试。打包命令读取编译好的 dist，拒绝覆盖同名文件。普通 `npm pack` 会保留开发清单。交给 ClawHub 的归档须使用 `pack:release` 输出，校验、安装测试和发布预览均指向同一份归档。发布前核对来源提交、文件列表和 SHA-256，取得用户确认。

## 依赖边界

- 仓库保留锁文件、OpenClaw SDK 和 TypeScript，用于开发和类型检查。Git 源码安装仍读取仓库清单。
- 打包脚本按 npm 的文件选择结果建立临时目录。归档清单移除开发脚本和 devDependencies，保留运行时依赖、peer 版本范围、Node 引擎、OpenClaw 入口、构建信息及兼容要求。
- OpenClaw 仍是运行插件所需的宿主。optional 标记告诉 npm 无需自动下载另一份宿主。使用类型声明的开发者通过宿主 SDK 解析 OpenClawPluginApi。
- 回归测试用空缓存离线安装，检查文件内容、依赖树和入口。若新增运行时依赖或安装脚本，须同步审查打包逻辑和测试，确保依赖与安装行为完整保留。

本地校验和依赖解析无法代替 ClawHub 的 Endor 分析。实际结果以对应版本的线上报告为准。
