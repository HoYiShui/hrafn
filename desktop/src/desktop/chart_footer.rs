use super::*;
use crate::chart::PriceScaleMode;
use jiff::{Timestamp, tz::TimeZone};
use std::time::Duration;

// City rules keep daylight saving changes aligned with the selected candle date.
const ZONES: &str = "Pacific/Honolulu America/Anchorage America/Juneau America/Los_Angeles America/Vancouver
    America/Denver America/Phoenix America/Chicago America/Mexico_City America/El_Salvador
    America/Bogota America/Lima America/New_York America/Toronto America/Caracas
    America/Argentina/Buenos_Aires America/Santiago America/Sao_Paulo Atlantic/Azores Europe/Dublin
    Europe/Lisbon Europe/London Atlantic/Reykjavik Europe/Amsterdam Europe/Belgrade Europe/Berlin
    Europe/Bratislava Europe/Brussels Europe/Budapest Africa/Casablanca Europe/Copenhagen Africa/Lagos
    Europe/Luxembourg Europe/Madrid Europe/Malta Europe/Oslo Europe/Paris Europe/Prague Europe/Rome
    Europe/Stockholm Africa/Tunis Europe/Vienna Europe/Warsaw Europe/Zurich Europe/Athens
    Europe/Bucharest Africa/Cairo Europe/Helsinki Asia/Jerusalem Africa/Johannesburg Asia/Nicosia
    Europe/Riga Europe/Tallinn Europe/Vilnius Asia/Bahrain Europe/Istanbul Asia/Kuwait Europe/Moscow
    Africa/Nairobi Asia/Qatar Asia/Riyadh Asia/Tehran Asia/Dubai Asia/Muscat Asia/Ashgabat Asia/Almaty
    Asia/Karachi Asia/Colombo Asia/Kolkata Asia/Kathmandu Asia/Dhaka Asia/Yangon Asia/Bangkok
    Asia/Ho_Chi_Minh Asia/Jakarta Asia/Chongqing Asia/Hong_Kong Asia/Kuala_Lumpur Asia/Manila
    Australia/Perth Asia/Shanghai Asia/Singapore Asia/Taipei Asia/Seoul Asia/Tokyo Australia/Brisbane
    Australia/Adelaide Australia/Sydney Pacific/Norfolk Pacific/Auckland Pacific/Fakaofo Pacific/Chatham";

fn list_time_zones(now: Timestamp) -> Vec<(String, TimeZone)> {
    let mut cities = ZONES
        .split_whitespace()
        .filter_map(|id| {
            let zone = TimeZone::get(id).ok()?;
            let city = match id {
                "Asia/Almaty" => "Astana",
                "America/El_Salvador" => "San Salvador",
                "Pacific/Fakaofo" => "Tokelau",
                "Pacific/Auckland" => "New Zealand",
                "Pacific/Norfolk" => "Norfolk Island",
                "Pacific/Chatham" => "Chatham Islands",
                _ => id.rsplit('/').next()?,
            };
            let offset = zone.to_offset(now).seconds();
            let suffix = if offset == 0 {
                String::new()
            } else {
                let mut text = format!("{:+}", offset / 3600);
                let minutes = offset.unsigned_abs() % 3600 / 60;
                if minutes != 0 {
                    text.push_str(&format!(":{minutes:02}"));
                }
                text
            };
            Some((
                offset,
                format!("(UTC{suffix}) {}", city.replace('_', " ")),
                zone,
            ))
        })
        .collect::<Vec<_>>();
    cities.sort_by_key(|item| item.0);
    std::iter::once(("UTC".to_owned(), TimeZone::UTC))
        .chain(cities.into_iter().map(|(_, label, zone)| (label, zone)))
        .collect()
}

#[derive(IntoElement)]
struct ClockLabel(Entity<Chart>);

struct ChartClock {
    chart: WeakEntity<Chart>,
    _tick: Task<()>,
}

impl RenderOnce for ClockLabel {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        window.use_keyed_state(("chart-clock", self.0.entity_id()), cx, |_, cx| {
            ChartClock {
                chart: self.0.downgrade(),
                _tick: cx.spawn(async move |this, cx| {
                    loop {
                        let ms = 1000 - Timestamp::now().as_millisecond().rem_euclid(1000);
                        cx.background_executor()
                            .timer(Duration::from_millis(ms as u64))
                            .await;
                        if this.update(cx, |_, cx| cx.notify()).is_err() {
                            break;
                        }
                    }
                }),
            }
        })
    }
}

impl Render for ChartClock {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        div().whitespace_nowrap().children(
            self.chart
                .upgrade()
                .map(|entity| entity.read(cx).format_clock(Timestamp::now())),
        )
    }
}

pub(super) fn time_zone_menu(
    entity: &Entity<Chart>,
    p: &'static Palette,
    source: String,
) -> Popover {
    let chart = entity.clone();
    let trigger = button(p, "snapshot-cutoff", false)
        .h(px(26.))
        .px(px(4.))
        .text_size(px(13.))
        .text_color(rgb(p.text))
        .aria_label("选择图表时区")
        .desktop_tip(Tooltip::dynamic(move |_, _| format!("选择时区 · {source}")))
        .child(ClockLabel(chart.clone()));
    Popover::with_opener(
        "chart-time-zones",
        move |toggle| trigger.on_click(move |_, w, cx| toggle(w, cx)),
        move |close, _, cx| {
            let current = chart.read(cx).time_zone();
            let mut menu = div()
                .id("chart-time-zone-list")
                .w(px(238.))
                .max_h(px(406.))
                .overflow_y_scroll()
                .flex()
                .flex_col()
                .gap(px(1.));
            for (i, (label, zone)) in list_time_zones(Timestamp::now()).into_iter().enumerate() {
                let active = current == &zone;
                let target = chart.clone();
                let close = close.clone();
                menu = menu.child(
                    button(p, ("chart-zone", i), active)
                        .h(px(30.))
                        .flex_shrink_0()
                        .justify_start()
                        .text_size(px(13.))
                        .aria_selected(active)
                        .child(label)
                        .on_click(move |_, w, cx| {
                            close(w, cx);
                            target.update(cx, |chart, cx| {
                                chart.set_time_zone(zone.clone());
                                cx.notify();
                            });
                        }),
                );
            }
            menu
        },
    )
}

pub(super) fn controls(
    entity: &Entity<Chart>,
    chart: &Chart,
    p: &'static Palette,
    source: String,
) -> Div {
    let mut controls = row()
        .flex_shrink_0()
        .gap(px(1.))
        .child(time_zone_menu(entity, p, source))
        .child(toolbar_divider(p));
    for (label, tip, mode) in [
        ("%", "百分比坐标", Some(PriceScaleMode::Percent)),
        ("log", "对数坐标", Some(PriceScaleMode::Log)),
        ("auto", "自动调整价格范围", None),
    ] {
        let active = mode.map_or_else(|| chart.is_auto_scale(), |m| chart.price_scale_mode() == m);
        let target = entity.clone();
        controls = controls.child(
            button(p, label, active)
                .h(px(26.))
                .px(px(5.))
                .text_size(px(13.))
                .rounded(px(4.))
                .aria_label(tip)
                .aria_selected(active)
                .desktop_tip(Tooltip::text(tip))
                .child(label)
                .on_click(move |_, _, cx| {
                    target.update(cx, |chart, cx| {
                        if let Some(mode) = mode {
                            chart.set_price_scale_mode(if chart.price_scale_mode() == mode {
                                PriceScaleMode::Linear
                            } else {
                                mode
                            });
                        } else {
                            chart.set_auto_scale(!chart.is_auto_scale());
                        }
                        cx.notify();
                    });
                }),
        );
    }
    controls
}
