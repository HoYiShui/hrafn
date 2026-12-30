//! Shared Desktop color roles. Read `Palette::get(cx)` during render so new
//! views follow application appearance, including changes while they are open.
use ely_core::theme::{ActiveTheme, Mode, Palette as ElyPalette, Theme};
use gpui::{App, BoxShadow, WindowAppearance, px, rgb, rgba};

#[derive(Clone, Copy)]
pub(crate) enum OverlayElevation {
    Compact,
    Floating,
}

pub(crate) struct Palette {
    pub background: u32,
    pub surface: u32,
    pub sidebar: u32,
    pub subtle: u32,
    pub overlay: u32,
    pub border: u32,
    pub border_strong: u32,
    pub text: u32,
    pub prose: u32,
    pub inline_code: u32,
    pub inline_fill: u32,
    pub muted: u32,
    pub accent: u32,
    pub accent_fill: u32,
    pub accent_hover: u32,
    pub on_accent: u32,
    pub hover: u32,
    pub pressed: u32,
    pub focus: u32,
    pub selection: u32,
    pub search_match: u32,
    pub search_active: u32,
    pub positive: u32,
    pub negative: u32,
    pub positive_fill: u32,
    pub warning: u32,
    pub warning_fill: u32,
    pub error_fill: u32,
    pub shadow: u32,
    pub chart: ChartPalette,
}

pub(crate) struct ChartPalette {
    pub background: u32,
    pub grid: u32,
    pub axis: u32,
    pub tag: u32,
    pub tag_text: u32,
    pub mono_outline: u32,
    pub forming: u32,
    pub drawing: u32,
    pub mono_up: u32,
    pub mono_down: u32,
    pub ema: [u32; 4],
    pub bollinger_mid: u32,
    pub bollinger_band: u32,
    pub rsi: u32,
    pub rsi_fill: u32,
    pub rsi_grid: u32,
    pub macd: u32,
    pub signal: u32,
    pub agent: u32,
    pub agent_fill: u32,
    pub on_agent: u32,
}

impl ChartPalette {
    // Keep candle direction colors consistent across appearances.
    pub const UP: u32 = 0x089981;
    pub const DOWN: u32 = 0xf23645;
}

const LIGHT: Palette = Palette {
    background: 0xffffff,
    surface: 0xffffff,
    sidebar: 0xf6f6f7,
    subtle: 0xf3f3f5,
    overlay: 0xffffff,
    border: 0xe6e6e8,
    border_strong: 0xd3d3d6,
    text: 0x181818,
    prose: 0x303137,
    inline_code: 0x664392,
    inline_fill: 0xeeeaf6,
    muted: 0x6a6a6a,
    accent: 0x4356bd,
    accent_fill: 0xecf0ff,
    accent_hover: 0xe0e7ff,
    on_accent: 0xffffff,
    hover: 0xeaeaec,
    pressed: 0xe1e1e4,
    focus: 0x5266cf,
    selection: 0xcfe0ff,
    search_match: 0xffecac,
    search_active: 0xffc16b,
    positive: 0x087964,
    negative: 0xb13843,
    positive_fill: 0xedf7f4,
    warning: 0x894622,
    warning_fill: 0xfff4e6,
    error_fill: 0xfdf0f1,
    shadow: 0x23305324,
    chart: ChartPalette {
        background: 0xffffff,
        grid: 0xe1e3e7,
        axis: 0xe6e6e8,
        tag: 0x181818,
        tag_text: 0xffffff,
        mono_outline: 0x404247,
        forming: 0x3768c9,
        drawing: 0x2962ff,
        mono_up: 0xdce0e6,
        mono_down: 0x979ba1,
        ema: [0x42454b, 0x646e7d, 0x6e7786, 0x565f6c],
        bollinger_mid: 0x99570e,
        bollinger_band: 0x3563a2,
        rsi: 0x7954ac,
        rsi_fill: 0xf7f5fc,
        rsi_grid: 0xe1daf1,
        macd: 0x276fbe,
        signal: 0x99570e,
        agent: 0x7453aa,
        agent_fill: 0xf5edff,
        on_agent: 0xffffff,
    },
};

const DARK: Palette = Palette {
    // UI roles are sRGB design values. The price plot has its own contrast scale.
    background: 0x24273a,
    surface: 0x24273a,
    sidebar: 0x181926,
    subtle: 0x363a4f,
    overlay: 0x1e2030,
    border: 0x363a4f,
    border_strong: 0x484e64,
    text: 0xcad3f5,
    prose: 0xcad3f5,
    inline_code: 0xc6a0f6,
    inline_fill: 0x303344,
    muted: 0xa5adcb,
    accent: 0xb9a3ea,
    accent_fill: 0x393952,
    accent_hover: 0x484761,
    on_accent: 0x181926,
    hover: 0x303344,
    pressed: 0x494d64,
    focus: 0x8aadf4,
    selection: 0x494d64,
    search_match: 0x594828,
    search_active: 0x885c2c,
    positive: 0x65cbb2,
    negative: 0xff929b,
    positive_fill: 0x223b37,
    warning: 0xf2b281,
    warning_fill: 0x382b26,
    error_fill: 0x3c282f,
    shadow: 0x080b1280,
    chart: ChartPalette {
        background: 0x19191b,
        grid: 0x2c2c30,
        axis: 0x39393e,
        tag: 0xb9c7e3,
        tag_text: 0x1c2639,
        mono_outline: 0xbec7d5,
        forming: 0x79a3ff,
        drawing: 0x80aaff,
        mono_up: 0x5a6579,
        mono_down: 0x858fa1,
        ema: [0xd1d7e2, 0x9ca8ba, 0x707d91, 0xafbac8],
        bollinger_mid: 0xf0b46d,
        bollinger_band: 0x8bb8ff,
        rsi: 0xc5a4f8,
        rsi_fill: 0x2a2339,
        rsi_grid: 0x4b3b60,
        macd: 0x83b7ff,
        signal: 0xf0b46d,
        agent: 0xc6a6f7,
        agent_fill: 0x302641,
        on_agent: 0x25193a,
    },
};

// Keep sidebar contrast independent of chart and document colors.
const SIDEBAR_DARK: Palette = Palette {
    selection: 0x252534,
    hover: 0x2a2a36,
    pressed: DARK.hover,
    prose: 0xa1a1a9,
    border: 0x2c2c32,
    accent_fill: DARK.hover,
    accent_hover: DARK.accent_fill,
    ..DARK
};
const SIDEBAR_LIGHT: Palette = Palette {
    sidebar: 0xf5f5f7,
    selection: 0xffffff,
    hover: 0xeaeaed,
    pressed: 0xe2e2e5,
    text: 0x17171b,
    prose: 0x35353b,
    muted: 0x676771,
    border: 0xe3e3e7,
    border_strong: 0xd7d7dd,
    ..LIGHT
};

impl Palette {
    pub(crate) fn muted_fill(cx: &App) -> u32 {
        Self::get(cx).subtle
    }

    pub(crate) fn overlay_border(cx: &App) -> u32 {
        let palette = Self::get(cx);
        match cx.theme().mode() {
            Mode::Light => palette.border,
            Mode::Dark => palette.border_strong,
        }
    }

    pub(crate) fn overlay_shadows(
        cx: &App,
        elevation: OverlayElevation,
        scale: f32,
        opacity: f32,
    ) -> Vec<BoxShadow> {
        elevation.build_shadows(cx.theme().mode(), scale, opacity)
    }
}

impl OverlayElevation {
    fn build_shadows(self, mode: Mode, scale: f32, opacity: f32) -> Vec<BoxShadow> {
        let dark = mode == Mode::Dark;
        let (drop_y, drop_sigma, spread, contact_sigma, drop_alpha, contact_alpha) =
            match (self, dark) {
                (OverlayElevation::Compact, true) => (2., 3., -1., 1., 0.25, 0.18),
                // In light mode the tooltip border alone separates it from the surface.
                (OverlayElevation::Compact, false) => return Vec::new(),
                (OverlayElevation::Floating, true) => (4., 6., -3., 1.5, 0.28, 0.16),
                (OverlayElevation::Floating, false) => (4., 6., -3., 1.5, 0.12, 0.06),
            };
        let tint = rgb(if dark { 0x000000 } else { 0x14161e });
        // The native reference specifies a CSS blur length, while GPUI takes sigma.
        vec![
            BoxShadow::new(
                px(0.),
                px(drop_y * scale),
                tint.alpha(drop_alpha * opacity).into(),
            )
            .blur_radius(px(drop_sigma * scale))
            .spread_radius(px(spread * scale)),
            BoxShadow::new(
                px(0.),
                px(scale),
                tint.alpha(contact_alpha * opacity).into(),
            )
            .blur_radius(px(contact_sigma * scale)),
        ]
    }
}

impl Palette {
    pub(crate) fn sidebar(cx: &App) -> &'static Self {
        match cx.try_global::<Theme>().map_or(Mode::Light, Theme::mode) {
            Mode::Light => &SIDEBAR_LIGHT,
            Mode::Dark => &SIDEBAR_DARK,
        }
    }

    pub(crate) fn get(cx: &App) -> &'static Self {
        Self::for_mode(cx.try_global::<Theme>().map_or(Mode::Light, Theme::mode))
    }

    fn for_mode(mode: Mode) -> &'static Self {
        match mode {
            Mode::Light => &LIGHT,
            Mode::Dark => &DARK,
        }
    }

    fn for_ely(&self, mode: Mode) -> ElyPalette {
        let mut colors = match mode {
            Mode::Light => ElyPalette::light(false),
            Mode::Dark => ElyPalette::dark(false),
        };
        colors.bg = rgb(self.background).into();
        colors.surface = rgb(self.surface).into();
        colors.sunken = rgb(self.subtle).into();
        colors.overlay = rgb(self.overlay).into();
        colors.hover = rgb(self.hover).into();
        colors.active = rgb(self.pressed).into();
        colors.border = rgb(self.border).into();
        colors.border_strong = rgb(self.border_strong).into();
        colors.fg = rgb(self.text).into();
        colors.fg_muted = rgb(self.muted).into();
        colors.fg_subtle = rgb(self.muted).into();
        colors.accent = rgb(self.accent).into();
        colors.accent_hover = rgb(self.focus).into();
        colors.on_accent = rgb(self.on_accent).into();
        colors.focus = rgb(self.focus).into();
        colors.link = rgb(self.accent).into();
        colors.selection = rgb(self.selection).into();
        colors.success = rgb(self.positive).into();
        colors.warning = rgb(self.warning).into();
        colors.warning_subtle = rgb(self.warning_fill).into();
        colors.danger = rgb(self.negative).into();
        colors.danger_subtle = rgb(self.error_fill).into();
        colors.shadow = rgba(self.shadow).into();
        colors.tooltip_bg = rgb(self.overlay).into();
        colors.tooltip_fg = rgb(self.text).into();
        colors
    }
}

#[test]
fn only_light_compact_overlays_omit_shadows() {
    use OverlayElevation::{Compact, Floating};
    for (mode, elevation, count) in [
        (Mode::Light, Compact, 0),
        (Mode::Dark, Compact, 2),
        (Mode::Light, Floating, 2),
        (Mode::Dark, Floating, 2),
    ] {
        for (scale, opacity) in [(1., 1.), (0.96, 0.2)] {
            assert_eq!(elevation.build_shadows(mode, scale, opacity).len(), count);
        }
    }
}

pub(crate) fn init(mode: Mode, cx: &mut App) {
    for mode in [Mode::Light, Mode::Dark] {
        Theme::set_palette(mode, Some(Palette::for_mode(mode).for_ely(mode)), cx);
    }
    Theme::set_mode_now(mode, cx);
}

pub(crate) fn apply_appearance(appearance: WindowAppearance, cx: &mut App) {
    let mode = Mode::from(appearance);
    if cx.theme().mode() != mode {
        Theme::set_mode_now(mode, cx);
    }
}
