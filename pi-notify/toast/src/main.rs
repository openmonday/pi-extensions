//! One-shot Claude-style toast. Usage: pi-notify-toast '<json {title, body, timeout}>'
//! Prints `click` on stdout when the card is clicked, then exits. Never activates itself.
use serde_json::{json, Value};
use std::io::Write;
use tao::{
    dpi::{LogicalSize, PhysicalPosition},
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder},
    window::WindowBuilder,
};
use wry::WebViewBuilder;

const WIDTH: f64 = 392.0; // card 360 + 16px shadow margin each side
const MARGIN: f64 = 4.0; // extra gap from the screen edge (physical margin adds on top)

#[derive(Debug)]
enum Msg {
    Resize(f64),
    Close,
    Click,
}

/// Usable area (x, y, w, h) in physical pixels of the monitor under the cursor.
fn work_area(m: &tao::monitor::MonitorHandle) -> (f64, f64, f64, f64) {
    let p = m.position();
    let s = m.size();
    #[cfg(target_os = "macos")]
    {
        use tao::platform::macos::MonitorHandleExtMacOS;
        if let Some(screen) = m.ns_screen() {
            let screen = unsafe { &*(screen as *const objc2_app_kit::NSScreen) };
            let (f, v, k) = (screen.frame(), screen.visibleFrame(), m.scale_factor());
            return (
                p.x as f64 + (v.origin.x - f.origin.x) * k,
                p.y as f64 + (f.origin.y + f.size.height - v.origin.y - v.size.height) * k,
                v.size.width * k,
                v.size.height * k,
            );
        }
    }
    (p.x as f64, p.y as f64, s.width as f64, s.height as f64)
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let arg = std::env::args().nth(1).unwrap_or_default();
    let payload: Value = serde_json::from_str(&arg).unwrap_or_else(|_| json!({}));
    let mut event_loop = EventLoopBuilder::<Msg>::with_user_event().build();
    #[cfg(target_os = "macos")]
    {
        use tao::platform::macos::{ActivationPolicy, EventLoopExtMacOS};
        event_loop.set_activation_policy(ActivationPolicy::Accessory);
        event_loop.set_activate_ignoring_other_apps(false);
    }
    let builder = WindowBuilder::new()
        .with_title("pi-notify")
        .with_visible(false)
        .with_decorations(false)
        .with_transparent(true)
        .with_always_on_top(true)
        .with_resizable(false)
        .with_focused(false)
        .with_visible_on_all_workspaces(true)
        .with_inner_size(LogicalSize::new(WIDTH, 140.0));
    #[cfg(target_os = "macos")]
    let builder = {
        use tao::platform::macos::WindowBuilderExtMacOS;
        builder.with_has_shadow(false)
    };
    let window = builder.build(&event_loop)?;
    let proxy = event_loop.create_proxy();
    // Payload is passed as JSON data, never interpolated as code.
    let init = format!("window.__TOAST__ = {payload};");
    let _view = WebViewBuilder::new()
        .with_transparent(true)
        .with_accept_first_mouse(true)
        .with_initialization_script(&init)
        .with_html(include_str!("../toast.html"))
        .with_ipc_handler(move |req| {
            let v: Value = serde_json::from_str(req.body()).unwrap_or_default();
            let _ = proxy.send_event(match v["type"].as_str() {
                Some("resize") => Msg::Resize(v["height"].as_f64().unwrap_or(140.0)),
                Some("click") => Msg::Click,
                _ => Msg::Close,
            });
        })
        .with_navigation_handler(|url| url == "about:blank")
        .with_new_window_req_handler(|_, _| wry::NewWindowResponse::Deny)
        .build(&window)?;

    let cursor = window
        .cursor_position()
        .unwrap_or(PhysicalPosition::new(0.0, 0.0));
    let monitor = window
        .monitor_from_point(cursor.x, cursor.y)
        .or_else(|| window.primary_monitor())
        .or_else(|| window.current_monitor());
    let mut shown = false;
    event_loop.run(move |event, _, flow| {
        *flow = ControlFlow::Wait;
        match event {
            Event::UserEvent(Msg::Resize(h)) => {
                let h = h.clamp(60.0, 320.0);
                window.set_inner_size(LogicalSize::new(WIDTH, h));
                if let Some(m) = &monitor {
                    let k = m.scale_factor();
                    let (x, y, w, _) = work_area(m);
                    let px = x + w - (WIDTH + MARGIN) * k;
                    window.set_outer_position(PhysicalPosition::new(
                        px.round() as i32,
                        (y + MARGIN * k).round() as i32,
                    ));
                }
                if !shown {
                    shown = true;
                    window.set_visible(true); // orderFront without activating the app
                }
            }
            Event::UserEvent(Msg::Click) => {
                window.set_visible(false);
                let mut out = std::io::stdout().lock();
                let _ = writeln!(out, "click");
                let _ = out.flush();
                *flow = ControlFlow::Exit;
            }
            Event::UserEvent(Msg::Close)
            | Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => *flow = ControlFlow::Exit,
            _ => {}
        }
    });
}
