# iPhone 原生相机测试

这个独立 app 直接调用正式项目的 `IOSStripCamera.swift`。它显示回调中的曝光档、照片张数、用时、快门和 ISO。JPEG 在读取回调后从临时目录删除。它用于验证横屏实时定位、原生拍摄和曝光元数据，出值服务无需启动。

## 构建和安装

1. 把精简构建包解压到你有权限使用的 GitHub 仓库根目录，保留 `.github`、`ios-camera-smoke` 和相机源码的路径。现有内网仓库无需迁移。私有仓库请使用剩余 Actions 配额。
2. 在默认分支提交这些文件。打开 **Actions → Build iOS Camera Smoke IPA → Run workflow**。构建完成后下载 **StripCameraSmoke** artifact，再解压得到 `StripCameraSmoke.ipa`。
3. 在 Windows [安装 AltStore Classic](https://faq.altstore.io/altstore-classic/how-to-install-altstore-windows)。连接并解锁 iPhone，按提示信任电脑。把 IPA 传到 iPhone 的「文件」App，在 **AltStore → My Apps → +** 打开这份 IPA。用自己的 Apple 账号在 AltStore 完成个人设备签名。按 iPhone 提示启用开发者模式。免费签名有效期为 7 天，可通过 AltStore 刷新。

## 真机检查

- 点击相机入口后，检查取景页进入横屏，左侧显示完整比色卡，右侧显示提示、倒计时和拍摄按钮。等待识别框跟随 6 个定位色块和试纸格位移动。
- 保持取景页开启，检查 60 秒归零后自动拍摄。点「立即拍照」应提前开始采集。

- 点「0 EV 单拍」，允许相机权限并完成拍摄。预期收到 **1/1** 张，曝光档为 **0 EV**。
- 在稳定光照下对同一试纸拍「三档包围曝光」。支持完整档位的设备应返回 **3/3** 张，常见档位为 **−1、0、+1 EV**。设备限制可能减少档位或截短 EV；如果相机回退到单拍，页面显示回退提示。用快门和 ISO 核对各档的实际变化。
- 进入相机后点「取消」，确认返回结果页并可以再次打开相机。