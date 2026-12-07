//! 仅识别同款旧应用的窗口，用于解释跨版本快捷键占用；不关闭或操纵其他进程。

/// 根据已知产品标题和 Tauri 窗口类筛选可能属于本应用的窗口。
#[cfg(windows)]
fn matches_window(title: &str, class_name: &str) -> bool {
    class_name == "Tauri Window"
        && matches!(
            title,
            "褶隙"
                | "Zhexii"
                | "弧间"
                | "Arclet"
                | "人民的待办"
                | "PeoplesTodo"
                | "快速捕获"
                | "Quick capture"
        )
}

/// 同时校验窗口特征与已知程序文件名，兼容历史名称及带版本号的可执行文件。
#[cfg(windows)]
fn matches_application(path: &std::path::Path, title: &str, class_name: &str) -> bool {
    if !matches_window(title, class_name) {
        return false;
    }
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    let name = name.to_ascii_lowercase();
    name == "peoplestodo.exe"
        || name == "peoples-todo.exe"
        || (name.starts_with("peoplestodo-") && name.ends_with(".exe"))
        || name == "arclet.exe"
        || (name.starts_with("arclet-") && name.ends_with(".exe"))
        || name == "zhexii.exe"
        || (name.starts_with("zhexii-") && name.ends_with(".exe"))
}

/// 读取 Windows 文件版本资源中的首个可用产品名称；资源缺失、过大或读取失败时返回 None。
#[cfg(windows)]
fn product_name(path: &std::path::Path) -> Option<String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW,
    };
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let length = unsafe { GetFileVersionInfoSizeW(wide.as_ptr(), std::ptr::null_mut()) };
    if length == 0 || length > 1024 * 1024 {
        return None;
    }
    let mut bytes = vec![0u8; length as usize];
    if unsafe { GetFileVersionInfoW(wide.as_ptr(), 0, length, bytes.as_mut_ptr().cast()) } == 0 {
        return None;
    }
    let translation: Vec<u16> = r"\VarFileInfo\Translation"
        .encode_utf16()
        .chain(Some(0))
        .collect();
    let mut pointer = std::ptr::null_mut();
    let mut size = 0;
    if unsafe {
        VerQueryValueW(
            bytes.as_ptr().cast(),
            translation.as_ptr(),
            &mut pointer,
            &mut size,
        )
    } == 0
        || pointer.is_null()
        || size < 4
    {
        return None;
    }
    let translations =
        unsafe { std::slice::from_raw_parts(pointer.cast::<u16>(), size as usize / 2) };
    for pair in translations.as_chunks::<2>().0 {
        let key: Vec<u16> = format!(
            r"\StringFileInfo\{:04x}{:04x}\ProductName",
            pair[0], pair[1]
        )
        .encode_utf16()
        .chain(Some(0))
        .collect();
        let mut value = std::ptr::null_mut();
        let mut chars = 0;
        if unsafe { VerQueryValueW(bytes.as_ptr().cast(), key.as_ptr(), &mut value, &mut chars) }
            != 0
            && !value.is_null()
            && chars > 0
        {
            let text = unsafe { std::slice::from_raw_parts(value.cast::<u16>(), chars as usize) };
            return Some(
                String::from_utf16_lossy(text)
                    .trim_end_matches('\0')
                    .to_string(),
            );
        }
    }
    None
}

/// 枚举其他进程的窗口，结合窗口、可执行文件名和产品资源识别并去重同款实例。
#[cfg(windows)]
pub(crate) fn other_instances() -> Vec<u32> {
    use std::path::PathBuf;
    use windows_sys::Win32::{
        Foundation::{CloseHandle, HWND, LPARAM},
        System::Threading::{
            OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
        },
        UI::WindowsAndMessaging::{
            EnumWindows, GetClassNameW, GetWindowTextW, GetWindowThreadProcessId,
        },
    };

    /// 同步枚举回调：检查窗口所属进程并将匹配的 PID 写入调用方提供的向量。
    /// data 必须指向枚举期间有效的 Vec<u32>，打开的进程句柄在查询后关闭。
    unsafe extern "system" fn visit(window: HWND, data: LPARAM) -> i32 {
        // EnumWindows calls synchronously; data points to the Vec owned by this invocation.
        let found = unsafe { &mut *(data as *mut Vec<u32>) };
        let mut pid = 0;
        unsafe { GetWindowThreadProcessId(window, &mut pid) };
        if pid == 0 || pid == std::process::id() || found.contains(&pid) {
            return 1;
        }
        let mut title = [0u16; 128];
        let mut class = [0u16; 64];
        let title_len = unsafe { GetWindowTextW(window, title.as_mut_ptr(), title.len() as i32) };
        let class_len = unsafe { GetClassNameW(window, class.as_mut_ptr(), class.len() as i32) };
        if title_len <= 0 || class_len <= 0 {
            return 1;
        }
        let title = String::from_utf16_lossy(&title[..title_len as usize]);
        let class = String::from_utf16_lossy(&class[..class_len as usize]);
        if !matches_window(&title, &class) {
            return 1;
        }
        let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if process.is_null() {
            return 1;
        }
        let mut buffer = [0u16; 32768];
        let mut length = buffer.len() as u32;
        let read =
            unsafe { QueryFullProcessImageNameW(process, 0, buffer.as_mut_ptr(), &mut length) };
        unsafe { CloseHandle(process) };
        if read != 0 {
            let path = PathBuf::from(String::from_utf16_lossy(&buffer[..length as usize]));
            if matches_application(&path, &title, &class)
                && matches!(
                    product_name(&path).as_deref(),
                    Some("Zhexii" | "Arclet" | "PeoplesTodo")
                )
            {
                found.push(pid);
            }
        }
        1
    }

    let mut found = Vec::new();
    unsafe { EnumWindows(Some(visit), &mut found as *mut Vec<u32> as LPARAM) };
    found
}

/// 非 Windows 平台暂不探测其他实例，返回空列表。
#[cfg(not(windows))]
pub(crate) fn other_instances() -> Vec<u32> {
    Vec::new()
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::path::Path;

    /// 版本资源存在时验证读取名称非空，并在提供探测路径时校验产品名称及可选的实例检测结果。
    #[test]
    fn version_reader_matches_actual_windows_product_resource() {
        let executable = std::env::current_exe().unwrap();
        let actual = product_name(&executable);
        // Rust test harnesses may omit version resources; production probes below
        // exercise the same reader against an existing built executable when supplied.
        if let Some(path) = std::env::var_os("PEOPLES_TODO_VERSION_PROBE") {
            assert!(matches!(
                product_name(Path::new(&path)).as_deref(),
                Some("Zhexii" | "Arclet" | "PeoplesTodo")
            ));
            let instances = other_instances();
            if std::env::var_os("PEOPLES_TODO_EXPECT_OTHER_INSTANCE").is_some() {
                assert!(!instances.is_empty());
            }
            println!("Detected other application process IDs: {instances:?}");
        }
        if let Some(value) = actual {
            assert!(!value.is_empty());
        }
    }

    /// 验证旧版应用识别必须同时匹配窗口类、标题和完整可执行文件名。
    #[test]
    fn old_app_detection_requires_matching_window_and_executable() {
        assert!(matches_application(
            Path::new("PeoplesTodo.exe"),
            "快速捕获",
            "Tauri Window"
        ));
        assert!(matches_application(
            Path::new("PeoplesTodo-0.1.0-shortcuts-x64.exe"),
            "人民的待办",
            "Tauri Window"
        ));
        assert!(!matches_application(
            Path::new("other.exe"),
            "快速捕获",
            "Tauri Window"
        ));
        assert!(!matches_application(
            Path::new("PeoplesTodo.exe"),
            "其他窗口",
            "Tauri Window"
        ));
        assert!(!matches_application(
            Path::new("PeoplesTodo.exe"),
            "快速捕获",
            "Other Class"
        ));
        assert!(!matches_application(
            Path::new("PeoplesTodo.exe.backup"),
            "快速捕获",
            "Tauri Window"
        ));
    }

    /// 验证更名后的双语标题与历史名称均可识别，且排除备份文件、辅助库和无关窗口。
    #[test]
    fn renamed_app_detection_supports_both_languages_and_legacy_windows() {
        for title in [
            "褶隙",
            "Zhexii",
            "弧间",
            "Arclet",
            "快速捕获",
            "Quick capture",
            "人民的待办",
            "PeoplesTodo",
        ] {
            for name in [
                "Zhexii.exe",
                "Zhexii-0.1.0-windows-x64.exe",
                "Arclet.exe",
                "Arclet-0.1.0-windows-x64.exe",
                "PeoplesTodo.exe",
            ] {
                assert!(matches_application(Path::new(name), title, "Tauri Window"));
            }
        }
        for name in [
            "other.exe",
            "Zhexii.exe.backup",
            "Zhexii-helper.dll",
            "Arclet.exe.backup",
            "Arclet-helper.dll",
        ] {
            assert!(!matches_application(
                Path::new(name),
                "褶隙",
                "Tauri Window"
            ));
        }
        assert!(!matches_application(
            Path::new("Arclet.exe"),
            "Other app",
            "Tauri Window"
        ));
        assert!(!matches_application(
            Path::new("Arclet.exe"),
            "Arclet",
            "Other Class"
        ));
        assert!(!matches_application(
            Path::new("Zhexii.exe"),
            "Other app",
            "Tauri Window"
        ));
        assert!(!matches_application(
            Path::new("Zhexii.exe"),
            "Zhexii",
            "Other Class"
        ));
    }
}
