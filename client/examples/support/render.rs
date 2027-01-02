use hrafn_client::chart::{Command, Layout};
use tiny_skia::{Color, Paint, PathBuilder, Pixmap, Rect, Stroke, Transform};
fn color(rgba: u32) -> Color {
    let [r, g, b, a] = rgba.to_be_bytes();
    Color::from_rgba8(r, g, b, a)
}

pub fn render(layout: Layout, commands: &[Command], background: u32, scale: f32) -> Pixmap {
    let mut image = Pixmap::new(
        (layout.width * scale).round() as u32,
        (layout.height * scale).round() as u32,
    )
    .unwrap();
    image.fill(color(background));
    let mut paint = Paint::default();
    paint.anti_alias = true;
    for c in commands {
        paint.set_color(color(c.rgba));
        match c.kind {
            1 => {
                let mut path = PathBuilder::new();
                path.move_to(c.x1, c.y1);
                path.line_to(c.x2, c.y2);
                let stroke = Stroke {
                    width: c.width,
                    ..Default::default()
                };
                image.stroke_path(
                    &path.finish().unwrap(),
                    &paint,
                    &stroke,
                    Transform::from_scale(scale, scale),
                    None,
                );
            }
            2 => {
                let rect = Rect::from_ltrb(c.x1, c.y1, c.x2, c.y2).unwrap();
                image.fill_rect(rect, &paint, Transform::from_scale(scale, scale), None);
            }
            _ => panic!("unsupported chart command {c:?}"),
        }
    }
    image
}
