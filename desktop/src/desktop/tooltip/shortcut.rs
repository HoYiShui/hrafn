use super::position_panel;
use gpui::*;

const BORDER: Pixels = px(1.);
const PANEL_PADDING: Point<Pixels> = point(px(9.75), px(4.875));
const KEY_PADDING: Point<Pixels> = point(px(4.875), px(1.625));
const GAP: Pixels = px(6.5);
const LABEL_HEIGHT: Pixels = px(15.5);
const KEY_FONT_SIZE: Pixels = px(13. * 2. / 3.);
const KEY_HEIGHT: Pixels = px(13. * 2. / 3. * 1.3);

pub(super) struct ShortcutColors {
    pub fill: Hsla,
    pub border: Hsla,
    pub text: Hsla,
    pub key_fill: Hsla,
    pub key_text: Hsla,
    pub dark: bool,
}

struct ShortcutLine {
    text: ShapedLine,
    color: Hsla,
    baseline: Pixels,
    height: Pixels,
}

fn line_baseline(height: Pixels, ascent: Pixels, descent: Pixels) -> Pixels {
    let ascent = ascent.round();
    // font-kit reports a signed descent. The line box reserves its magnitude,
    // as GPUI already does for the shaped runs used during paint.
    let descent = descent.abs().round();
    ascent + ((height - ascent - descent) / 2.).floor()
}

// Core Graphics places a glyph at the preceding subdivision of the device
// pixel. The number of subdivisions decreases as the em gets larger.
fn glyph_x(pen: Pixels, em: Pixels, density: f32) -> Pixels {
    let phases = (100. / (3. * f32::from(em) * density)).ceil().clamp(1., 5.);
    (pen * density * phases).floor() / phases / density
}

impl ShortcutLine {
    fn shape(
        text: &SharedString,
        font: Font,
        font_size: Pixels,
        height: Pixels,
        color: Hsla,
        window: &Window,
    ) -> Self {
        let text_system = window.text_system();
        let font_id = text_system.resolve_font(&font);
        let baseline = line_baseline(
            height,
            text_system.ascent(font_id, font_size),
            text_system.descent(font_id, font_size),
        );
        let run = TextRun {
            len: text.len(),
            font,
            color,
            background_color: None,
            underline: None,
            strikethrough: None,
        };
        Self {
            text: text_system.shape_line(text.clone(), font_size, &[run], None),
            color,
            baseline,
            height,
        }
    }

    fn paint(&self, mut origin: Point<Pixels>, window: &mut Window, cx: &mut App) {
        let density = window.scale_factor();
        let baseline = snap_edge(origin.y + self.baseline, density);
        // Keep GPUI's shaped advances and fallback runs. Snap only the final
        // device positions, without accumulating error from preceding glyphs.
        if cfg!(target_os = "macos")
            && self
                .text
                .runs
                .iter()
                .all(|run| run.glyphs.iter().all(|glyph| !glyph.is_emoji))
        {
            let em = self.text.font_size;
            for run in &self.text.runs {
                for glyph in &run.glyphs {
                    let x = glyph_x(origin.x + glyph.position.x, em, density);
                    let pen = point(x, baseline + glyph.position.y);
                    let _ = window.paint_glyph(pen, run.font_id, glyph.id, em, self.color);
                }
            }
            return;
        }
        origin.y = baseline - (self.height + self.text.ascent - self.text.descent) / 2.;
        let _ = self
            .text
            .paint(origin, self.height, TextAlign::Left, None, window, cx);
    }
}

struct ShortcutLayout {
    size: Size<Pixels>,
    label: Point<Pixels>,
    keycap: Bounds<Pixels>,
}

impl ShortcutLayout {
    fn new(label_width: Pixels, keys_width: Option<Pixels>, scale: f32) -> Self {
        let inset = PANEL_PADDING * scale + point(BORDER, BORDER) * scale;
        let Some(keys_width) = keys_width else {
            return Self {
                size: size(
                    label_width + inset.x * 2.,
                    LABEL_HEIGHT * scale + inset.y * 2.,
                ),
                label: inset,
                keycap: Bounds::default(),
            };
        };
        let key_padding = KEY_PADDING * scale;
        let key_size = size(
            keys_width + key_padding.x * 2.,
            KEY_HEIGHT * scale + key_padding.y * 2.,
        );
        let label_height = LABEL_HEIGHT * scale;
        let row_height = label_height.max(key_size.height);
        let key_left = inset.x + label_width + GAP * scale;
        Self {
            size: size(
                key_left + key_size.width + inset.x,
                row_height + inset.y * 2.,
            ),
            label: point(inset.x, inset.y + (row_height - label_height) / 2.),
            keycap: Bounds::new(
                point(key_left, inset.y + (row_height - key_size.height) / 2.),
                key_size,
            ),
        }
    }

    fn get_surface_bounds(&self, origin: Point<Pixels>, density: f32) -> Bounds<Pixels> {
        let end = origin + point(self.size.width, self.size.height);
        // Resolve horizontal ties symmetrically about an on-grid control center.
        // Resolve vertical ties inward so the outline does not gain a device row
        // when exactly half a pixel of its height falls outside the span.
        Bounds::from_corners(
            point(
                snap_lower_edge(origin.x, density),
                snap_edge(origin.y, density),
            ),
            point(snap_edge(end.x, density), snap_lower_edge(end.y, density)),
        )
    }
}

pub(super) struct ShortcutPanel {
    label: ShortcutLine,
    keys: Option<ShortcutLine>,
    layout: ShortcutLayout,
    colors: ShortcutColors,
    scale: f32,
    opacity: f32,
}

impl ShortcutPanel {
    pub(super) fn new(
        label: &SharedString,
        keys: Option<&SharedString>,
        label_font: Font,
        colors: ShortcutColors,
        max_width: Pixels,
        progress: f32,
        window: &Window,
    ) -> Option<Self> {
        if label.contains('\n') || keys.is_some_and(|keys| keys.contains('\n')) {
            return None;
        }
        let scale = 0.95 + 0.05 * progress;
        let label = ShortcutLine::shape(
            label,
            label_font,
            px(11.) * scale,
            LABEL_HEIGHT * scale,
            colors.text.opacity(progress),
            window,
        );
        let keys = keys.map(|keys| {
            ShortcutLine::shape(
                keys,
                font("Ioskeley Mono"),
                KEY_FONT_SIZE * scale,
                KEY_HEIGHT * scale,
                colors.key_text.opacity(progress),
                window,
            )
        });
        let layout = ShortcutLayout::new(
            label.text.width(),
            keys.as_ref().map(|k| k.text.width()),
            scale,
        );
        (layout.size.width <= max_width * scale).then_some(Self {
            label,
            keys,
            layout,
            colors,
            scale,
            opacity: progress,
        })
    }

    pub(super) fn paint(
        &self,
        control: Bounds<Pixels>,
        gap: Pixels,
        below: bool,
        window: &mut Window,
        cx: &mut App,
    ) {
        let density = window.scale_factor();
        let viewport = window.viewport_size();
        let origin = position_panel(control, self.layout.size, viewport, gap, below);
        let surface = self.layout.get_surface_bounds(origin, density);
        let radius = px(7.) * self.scale;
        let shadow_color = |dark, light| {
            rgba(if self.colors.dark { dark } else { light })
                .opacity(self.opacity)
                .into()
        };
        // GPUI's blur parameter is sigma. The reference's blur lengths are twice sigma.
        window.paint_drop_shadows(
            surface,
            radius.into(),
            &[
                BoxShadow::new(
                    px(0.),
                    px(2.) * self.scale,
                    shadow_color(0x00000040, 0x14161e1f),
                )
                .blur_radius(px(3.) * self.scale)
                .spread_radius(px(-1.) * self.scale),
                BoxShadow::new(
                    px(0.),
                    px(1.) * self.scale,
                    shadow_color(0x0000002e, 0x14161e0f),
                )
                .blur_radius(px(1.) * self.scale),
            ],
        );
        let stroke = snap_edge(BORDER * self.scale, density).max(px(1. / density));
        paint_surface(
            window,
            surface,
            radius,
            self.colors.fill.opacity(self.opacity),
            stroke,
            self.colors.border.opacity(self.opacity),
        );
        self.label.paint(origin + self.layout.label, window, cx);
        let Some(keys) = &self.keys else {
            return;
        };
        let keycap = self.layout.keycap + origin;
        let snapped_keycap = Bounds::from_corners(
            keycap.origin.map(|edge| snap_edge(edge, density)),
            keycap.bottom_right().map(|edge| snap_edge(edge, density)),
        );
        paint_surface(
            window,
            snapped_keycap,
            px(4.) * self.scale,
            self.colors.key_fill.opacity(0.5 * self.opacity),
            px(0.),
            transparent_black(),
        );
        keys.paint(keycap.origin + KEY_PADDING * self.scale, window, cx);
    }
}

fn snap_edge(edge: Pixels, density: f32) -> Pixels {
    (edge * density).round() / density
}

fn snap_lower_edge(edge: Pixels, density: f32) -> Pixels {
    px((f32::from(edge) * density - 0.5).ceil() / density)
}

fn paint_surface(
    window: &mut Window,
    bounds: Bounds<Pixels>,
    radius: Pixels,
    fill: Hsla,
    stroke: Pixels,
    border: Hsla,
) {
    if cfg!(target_os = "macos") {
        let mut fill_path = PathBuilder::fill();
        let inner = bounds.inset(stroke);
        let inner_radius = (radius - stroke).max(px(0.));
        add_continuous_rect(&mut fill_path, inner, inner_radius);
        if let Ok(fill_path) = fill_path.build() {
            if stroke == px(0.) {
                window.paint_path(fill_path, fill);
                return;
            }
            // Lyon's even-odd fill makes the inner contour a hole in the stroke.
            let mut border_path = PathBuilder::fill();
            add_continuous_rect(&mut border_path, bounds, radius);
            add_continuous_rect(&mut border_path, inner, inner_radius);
            if let Ok(border_path) = border_path.build() {
                window.paint_path(border_path, border);
                window.paint_path(fill_path, fill);
                return;
            }
        }
    }
    window.paint_quad(quad(
        bounds,
        radius,
        fill,
        stroke,
        border,
        BorderStyle::Solid,
    ));
}

fn add_continuous_rect(path: &mut PathBuilder, bounds: Bounds<Pixels>, radius: Pixels) {
    // Two cubic segments approximate the reference's continuous corner. Fit
    // their extent to the short side when two corners would otherwise overlap.
    let extent = (radius * 1.528665).min(bounds.size.width.min(bounds.size.height) / 2.);
    let diagonal = extent * (0.2929 / 1.528665);
    let tangent = extent * (0.2475 / 1.528665);
    let control = extent * (0.7717 / 1.528665);
    let corners = [
        (bounds.top_right(), point(-1., 0.), point(0., 1.)),
        (bounds.bottom_right(), point(0., -1.), point(-1., 0.)),
        (bounds.bottom_left(), point(1., 0.), point(0., -1.)),
        (bounds.origin, point(0., 1.), point(1., 0.)),
    ];
    for (index, (corner, along, across)) in corners.into_iter().enumerate() {
        let at = |x, y| corner + along.map(|factor| x * factor) + across.map(|factor| y * factor);
        let start = at(extent, px(0.));
        if index == 0 {
            path.move_to(start);
        } else {
            path.line_to(start);
        }
        path.cubic_bezier_to(
            at(diagonal, diagonal),
            at(control, px(0.)),
            at(diagonal + tangent, diagonal - tangent),
        );
        path.cubic_bezier_to(
            at(px(0.), extent),
            at(diagonal - tangent, diagonal + tangent),
            at(px(0.), control),
        );
    }
    path.close();
}

#[cfg(test)]
mod tests {
    use super::{BORDER, KEY_PADDING, ShortcutLayout, position_panel, snap_edge};
    use gpui::{Bounds, point, px, size};

    #[test]
    fn glyph_pens_snap_left_at_the_device_em_size() {
        use super::glyph_x;
        assert_eq!(glyph_x(px(12.22), px(11.), 2.), px(12.));
        assert_eq!(glyph_x(px(12.25), px(11.), 2.), px(12.25));
        assert_eq!(glyph_x(px(12.49), super::KEY_FONT_SIZE, 2.), px(12.25));
        assert_eq!(glyph_x(px(12.49), px(11.), 1.), px(12.25));
        assert_eq!(glyph_x(px(12.49), px(18.), 2.), px(12.));
    }

    #[test]
    fn shortcut_baseline_uses_distance_below_the_baseline_for_both_metric_conventions() {
        for sign in [-1., 1.] {
            assert_eq!(
                super::line_baseline(px(15.5), px(10.1), px(2.3 * sign)),
                px(11.)
            );
            assert_eq!(
                super::line_baseline(super::KEY_HEIGHT, px(8.), px(2. * sign)),
                px(8.)
            );
        }
    }

    #[test]
    fn shortcut_surface_preserves_center_on_the_device_grid() {
        let viewport = size(px(640.), px(256.));
        let measure = |layout: &ShortcutLayout, center_x, top, density: f32| {
            let control = Bounds::new(
                point(px(center_x) - px(13.), px(top)),
                size(px(26.), px(26.)),
            );
            let origin = position_panel(control, layout.size, viewport, px(6.), true);
            let surface = layout.get_surface_bounds(origin, density);
            let stroke = snap_edge(BORDER, density).max(px(1. / density));
            let fill = surface.inset(stroke);
            assert_eq!(fill.center().x, control.center().x);
            (
                fill.size.map(|edge| edge * density),
                (fill.top() - control.bottom()) * density,
            )
        };
        let search = ShortcutLayout::new(px(44.), Some(px(15.6)), 1.);
        let toggle = ShortcutLayout::new(px(55.), Some(px(15.6)), 1.);
        assert_eq!(
            measure(&search, 127.5, 9.5, 2.),
            (size(px(190.), px(50.)), px(14.))
        );
        assert_eq!(
            measure(&toggle, 120.5, 9.5, 2.),
            (size(px(212.), px(50.)), px(14.))
        );
        // The same geometry achieves the odd span and half-pixel gap at the reference's actual AX phase.
        assert_eq!(
            measure(&toggle, 119.75, 9.75, 2.),
            (size(px(213.), px(50.)), px(14.5))
        );
        assert_eq!(
            measure(&search, 127., 9., 1.),
            (size(px(96.), px(25.)), px(7.))
        );
    }

    #[test]
    fn plain_label_reserves_no_keycap_or_gap() {
        let plain = ShortcutLayout::new(px(44.), None, 1.);
        assert_eq!(plain.size, size(px(65.5), px(27.25)));
        assert_eq!(plain.label, point(px(10.75), px(5.875)));
        assert_eq!(plain.keycap.size, size(px(0.), px(0.)));
    }

    #[test]
    fn keycap_padding_tracks_glyph_advance_without_rounding_each_inset() {
        let layout = ShortcutLayout::new(px(43.7432), Some(px(15.6)), 1.);
        let more_text = ShortcutLayout::new(px(44.), Some(px(16.125)), 1.);
        let difference = more_text.size.width - layout.size.width;
        assert!((f32::from(difference) - 0.7818).abs() < 0.00001);
        assert_eq!(layout.keycap.size.width, px(15.6) + KEY_PADDING.x * 2.);
        assert_eq!(layout.keycap.center().y, layout.size.height / 2.);
    }

    #[cfg(feature = "replay-gpu")]
    #[gpui::test]
    fn gpui_hitbox_quantizes_centered_title_row_bounds(cx: &mut gpui::TestAppContext) {
        use gpui::{AvailableSpace, HitboxBehavior, ParentElement, Styled, canvas, div};
        use std::{cell::Cell, rc::Rc};

        let cx = cx.add_empty_window();
        for (density, expected_top) in [(1., px(9.)), (2., px(9.5))] {
            cx.simulate_scale_factor_change(density);
            let result = Rc::new(Cell::new(None));
            let measured = result.clone();
            cx.draw(
                point(px(0.), px(0.)),
                size(AvailableSpace::MaxContent, AvailableSpace::MaxContent),
                move |_, _| {
                    div().flex().items_center().h(px(45.5)).child(
                        div().size(px(26.)).child(
                            canvas(
                                move |bounds, window, _| {
                                    let hitbox =
                                        window.insert_hitbox(bounds, HitboxBehavior::Normal);
                                    measured.set(Some(hitbox.bounds));
                                },
                                |_, (), _, _| {},
                            )
                            .size_full(),
                        ),
                    )
                },
            );
            assert_eq!(
                result.get(),
                Some(Bounds::new(
                    point(px(0.), expected_top),
                    size(px(26.), px(26.))
                ))
            );
        }
    }
}
