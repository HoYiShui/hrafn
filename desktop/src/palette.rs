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
    background: 0x19191b,
    surface: 0x232326,
    sidebar: 0x1f1f21,
    subtle: 0x2b2b2e,
    overlay: 0x262629,
    border: 0x363639,
    border_strong: 0x525256,
    text: 0xeeeeef,
    prose: 0xd6d7df,
    inline_code: 0xd3b7fa,
    inline_fill: 0x393248,
    muted: 0xababaf,
    accent: 0xaebcff,
    accent_fill: 0x2d3858,
    accent_hover: 0x39466c,
    on_accent: 0x1a2345,
    hover: 0x303034,
    pressed: 0x404045,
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
    // Design values in sRGB, independent of the display's ICC profile.
    sidebar: 0x181926,
    selection: 0x252534,
    hover: 0x2a2a36,
    pressed: 0x303344,
    text: 0xcad3f5,
    prose: 0xa1a1a9,
    muted: 0xa5adcb,
    border: 0x2c2c32,
    border_strong: 0x484e64,
    accent: 0xb9a3ea,
    accent_fill: 0x303344,
    accent_hover: 0x393952,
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
        match cx.try_global::<Theme>().map_or(Mode::Light, Theme::mode) {
            Mode::Light => LIGHT.subtle,
            Mode::Dark => 0x363a4f,
        }
    }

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
