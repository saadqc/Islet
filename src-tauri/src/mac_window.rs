use objc2::{
    msg_send,
    runtime::{AnyObject, Bool},
    sel,
};
use objc2_foundation::NSEdgeInsets;

pub fn show(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    window.with_webview(|platform| {
        // Tauri supplies a live WKWebView and calls this closure on the main thread.
        let Some(webview) = (unsafe { platform.inner().cast::<AnyObject>().as_ref() }) else {
            return;
        };
        let can_set: Bool =
            unsafe { msg_send![webview, respondsToSelector: sel!(setObscuredContentInsets:)] };
        if can_set.as_bool() {
            // In macOS 26, automatic inset updates can outlive a closing
            // WebPageProxy (WebKit bug 309108). The public setter switches
            // to explicit insets only when the value changes. Make that
            // transition before showing the webview, then use zero insets.
            let zero = NSEdgeInsets {
                top: 0.0,
                left: 0.0,
                bottom: 0.0,
                right: 0.0,
            };
            let initial = NSEdgeInsets { top: 1.0, ..zero };
            unsafe {
                let _: () = msg_send![webview, setObscuredContentInsets: initial];
                let _: () = msg_send![webview, setObscuredContentInsets: zero];
            }
        }
    })?;
    window.show()
}
