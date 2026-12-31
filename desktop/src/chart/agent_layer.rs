use super::*;

const BADGE_WIDTH: f32 = 40.;
const BADGE_HEIGHT: f32 = 19.;

// The analysis and a later Watch review can independently cite the same line.
// Paint its geometry once, with the selected source taking precedence. Keep
// every source in plot_badges so both messages remain independently reachable.
fn visible_geometry(marks: &[AgentMark], selected: bool) -> impl Iterator<Item = &AgentMark> {
    marks.iter().enumerate().filter_map(move |(index, mark)| {
        if mark.selected != selected {
            return None;
        }
        let already_drawn = marks[..index]
            .iter()
            .any(|other| other.selected == selected && other.annotation == mark.annotation);
        let highlighted = !selected
            && marks
                .iter()
                .any(|other| other.selected && other.annotation == mark.annotation);
        (!already_drawn && !highlighted).then_some(mark)
    })
}

fn source_label(mark: &AgentMark) -> &'static str {
    if mark.dialogue { "Agent" } else { "Watch" }
}

pub(super) fn plot_geometry(
    p: &Palette,
    mut layer: Div,
    axes: Axes,
    marks: &[AgentMark],
    selected: bool,
) -> Div {
    for mark in visible_geometry(marks, selected) {
        layer = plot_mark_with_tone(
            p,
            layer,
            axes,
            mark.annotation,
            mark.selected,
            false,
            Some(p.chart.agent),
        );
    }
    layer
}

pub(super) fn plot_badges(
    mut layer: Div,
    axes: Axes,
    marks: &[AgentMark],
    selected: Option<Annotation>,
    cx: &Context<Chart>,
) -> Div {
    let p = Palette::get(cx);
    let (bottom, top) = axes.price.range;
    let right = axes.time.range.1 - BADGE_WIDTH - 2.;
    // An active position prints price and risk/reward on the same line as its entry.
    // Reserve the actual rows after the edge and close-price adjustments in plot_position.
    let mut label_rows = Vec::new();
    for annotation in selected
        .into_iter()
        .chain(marks.iter().filter(|m| m.selected).map(|m| m.annotation))
    {
        if let Annotation::Position(position) = annotation {
            if axes.time.at(position.end_ms as f64) < 0.
                || axes.time.at(position.start_ms as f64) > axes.time.range.1
            {
                continue;
            }
            let mut levels = [position.take_profit, position.entry, position.stop_loss];
            levels.sort_unstable_by(|a, b| b.cmp(a));
            label_rows.extend(
                mark_label_centers(levels.map(|p| axes.price.at(p.as_f64())), top, bottom)
                    .into_iter()
                    .flatten(),
            );
        }
    }
    let grips: Vec<_> = selected
        .into_iter()
        .flat_map(|mark| {
            drawing::grips(mark)
                .iter()
                .map(move |&grip| drawing::grip_point(axes, mark, grip))
        })
        .collect();
    let mut badges: Vec<(f32, f32, &AgentMark)> = Vec::new();
    for mark in marks.iter().rev() {
        let Some((anchor_x, anchor_y)) = badge_anchor(axes, mark.annotation) else {
            continue;
        };
        let left = (anchor_x - BADGE_WIDTH / 2.).clamp(2., right);
        let base = anchor_y - BADGE_HEIGHT / 2.;
        let Some((x, y)) = [0., -1., 1., -2., 2., -3., 3.]
            .into_iter()
            .map(|row| {
                (base + row * (BADGE_HEIGHT + 4.)).clamp(top + 2., bottom - BADGE_HEIGHT - 2.)
            })
            .filter(|y| {
                label_rows.iter().all(|center| {
                    (y + BADGE_HEIGHT / 2. - center).abs()
                        >= (LABEL_HEIGHT + BADGE_HEIGHT) / 2. + 2.
                })
            })
            .flat_map(|y| {
                [0., 1., -1., 2., -2.]
                    .into_iter()
                    .map(move |column| ((left + column * (BADGE_WIDTH + 3.)).clamp(2., right), y))
            })
            .find(|&(x, y)| {
                !grips.iter().any(|&(gx, gy)| {
                    (x - 6. ..=x + BADGE_WIDTH + 6.).contains(&gx)
                        && (y - 6. ..=y + BADGE_HEIGHT + 6.).contains(&gy)
                }) && badges.iter().all(|&(used_x, used_y, _)| {
                    (x - used_x).abs() >= BADGE_WIDTH + 1.
                        || (y - used_y).abs() >= BADGE_HEIGHT + 1.
                })
            })
        else {
            continue;
        };
        badges.push((x, y, mark));
        let edge = anchor_x.clamp(x, x + BADGE_WIDTH);
        let edge_y = anchor_y.clamp(y, y + BADGE_HEIGHT);
        if (edge_y - anchor_y).abs() > 1. {
            // Stop short of the reserved label instead of crossing its text.
            let height = ((edge_y - anchor_y).abs() - LABEL_HEIGHT / 2.).clamp(0., 10.);
            let start = if edge_y < anchor_y {
                edge_y
            } else {
                edge_y - height
            };
            layer = layer
                .child(rect(x + BADGE_WIDTH / 2., start - top, 1., height).bg(rgb(p.chart.agent)));
        } else if (edge - anchor_x).abs() > 1. {
            layer = layer.child(
                rect(
                    edge.min(anchor_x),
                    anchor_y - top,
                    (edge - anchor_x).abs(),
                    1.,
                )
                .bg(rgb(p.chart.agent)),
            );
        }
    }
    for (x, y, mark) in badges {
        let (id, revision) = (mark.drawing_ref, mark.revision);
        let badge = rect(x, y - top, BADGE_WIDTH, BADGE_HEIGHT);
        layer = layer.child(
            window_button_probe!(badge, format!("agent-badge-{id}-{revision}"))
                .id(id)
                .role(Role::Button)
                .cursor_pointer()
                .rounded(px(4.))
                .border_1()
                .border_color(rgb(p.chart.agent))
                .bg(rgb(if mark.selected {
                    p.chart.agent
                } else {
                    p.chart.agent_fill
                }))
                .text_color(rgb(if mark.selected {
                    p.chart.on_agent
                } else {
                    p.chart.agent
                }))
                .text_center()
                .text_size(px(11.))
                .line_height(px(17.))
                .aria_label(source_label(mark))
                .child(source_label(mark))
                .on_mouse_down(MouseButton::Left, |_, window, cx| {
                    window.prevent_default();
                    cx.stop_propagation();
                })
                .on_click(cx.listener(move |_, _, _, cx| {
                    cx.stop_propagation();
                    cx.emit(AgentMarkClicked(id, revision));
                })),
        );
    }
    layer
}

fn badge_anchor(axes: Axes, mark: Annotation) -> Option<PlotPoint> {
    let left = axes.time.at(mark.start_ms() as f64);
    let right = axes.time.at(mark.end_ms() as f64);
    let (min_x, max_x) = axes.time.range;
    if !matches!(mark, Annotation::Horizontal { .. }) && (left > max_x || right < min_x) {
        return None;
    }
    let x = left
        .max(min_x)
        .midpoint(right.min(max_x))
        .clamp(min_x, max_x);
    let scale = axes.price.scale;
    let fraction = if right > left {
        f64::from((x - left) / (right - left))
    } else {
        0.5
    };
    let price = match mark {
        Annotation::Position(mark) => mark.entry.as_f64(),
        Annotation::Horizontal { price, .. } => price.as_f64(),
        Annotation::Trend {
            start_price,
            end_price,
            ..
        } => scale.interpolate(start_price.as_f64(), end_price.as_f64(), fraction),
        Annotation::Channel(channel) => {
            let lower = scale.interpolate(
                channel.lower_start_price.as_f64(),
                channel.lower_end_price.as_f64(),
                fraction,
            );
            let upper = scale.interpolate(
                channel.upper_start_price.as_f64(),
                channel.upper_end_price.as_f64(),
                fraction,
            );
            scale.interpolate(lower, upper, 0.5)
        }
        _ => {
            let (low, high) = mark.price_range();
            scale.interpolate(low.as_f64(), high.as_f64(), 0.5)
        }
    };
    let y = axes.price.at(price);
    axes.contains((x, y)).then_some((x, y))
}

#[cfg(test)]
mod tests {
    use super::{AgentMark, Annotation, source_label, visible_geometry};
    use crate::annotation::Instrument;

    #[test]
    fn watch_and_dialogue_keep_distinct_sources_for_one_visible_trend() {
        let trend = |end| Annotation::Trend {
            start_ms: 1_798_505_100_000,
            end_ms: 1_798_506_000_000,
            start_price: Instrument::Btc.round_price(48966.).unwrap(),
            end_price: Instrument::Btc.round_price(end).unwrap(),
        };
        let mut marks = [true, false].map(|dialogue| AgentMark {
            dialogue,
            can_adjust: dialogue,
            annotation: trend(48954.),
            drawing_ref: uuid::Uuid::new_v4(),
            revision: 1,
            selected: false,
        });
        assert_eq!(marks.each_ref().map(source_label), ["Agent", "Watch"]);
        assert_eq!(visible_geometry(&marks, false).count(), 1);
        for index in [0, 1] {
            marks[index].selected = true;
            assert_eq!(visible_geometry(&marks, false).count(), 0);
            assert_eq!(
                visible_geometry(&marks, true).collect::<Vec<_>>(),
                [&marks[index]]
            );
            marks[index].selected = false;
        }
        marks[1].annotation = trend(48955.);
        assert_eq!(visible_geometry(&marks, false).count(), 2);
    }
}
