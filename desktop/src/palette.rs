//! Shared Desktop color roles. Read `Palette::get(cx)` during render so new
//! views follow application appearance, including changes while they are open.
use ely_core::theme::{ActiveTheme, Mode, Palette as ElyPalette, Theme};
use gpui::{App, WindowAppearance, rgb, rgba};

pub(crate) struct Palette {
    pub background: u32,
    pub surface: u32,
    pub sidebar: u32,
    pub subtle: u32,
    pub overlay: u32,
    pub border: u32,
    pub border_strong: u32,
    pub text: u32,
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
    pub tag_neutral: u32,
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
    // Instrument direction and drawing fills keep their existing hues in both modes.
    pub const UP: u32 = 0x279c87;
    pub const DOWN: u32 = 0xe06970;
}

const LIGHT: Palette = Palette {
    background: 0xfdfdfe,
    surface: 0xffffff,
    sidebar: 0xf4f5f8,
    subtle: 0xf1f3f7,
    overlay: 0xffffff,
    border: 0xe0e3eb,
    border_strong: 0xc7cedb,
    text: 0x202432,
    muted: 0x5d677a,
    accent: 0x4356bd,
    accent_fill: 0xecf0ff,
    accent_hover: 0xe0e7ff,
    on_accent: 0xffffff,
    hover: 0xe9edf4,
    pressed: 0xdde4ef,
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
        grid: 0xeceff4,
        axis: 0xdce1ea,
        tag: 0x34405a,
        tag_text: 0xffffff,
        tag_neutral: 0x606977,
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
    background: 0x191c23,
    surface: 0x222630,
    sidebar: 0x1e222b,
    subtle: 0x272c37,
    overlay: 0x262b36,
    border: 0x343b49,
    border_strong: 0x485268,
    text: 0xe5e9f1,
    muted: 0xaeb8cb,
    accent: 0xaebcff,
    accent_fill: 0x2d3858,
    accent_hover: 0x39466c,
    on_accent: 0x1a2345,
    hover: 0x303747,
    pressed: 0x3d465b,
    focus: 0x9bacff,
    selection: 0x3a5079,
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
        background: 0x1b1f28,
        grid: 0x2b3140,
        axis: 0x394151,
        tag: 0xb9c7e3,
        tag_text: 0x1c2639,
        tag_neutral: 0xb9c4d6,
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

impl Palette {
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
