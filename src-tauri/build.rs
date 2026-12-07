/// 跟踪固定公开信任配置并执行 Tauri 构建辅助流程；不读取私钥或环境信任覆盖。
fn main() {
    println!("cargo:rerun-if-changed=../config/update-trust.json");
    tauri_build::build()
}
