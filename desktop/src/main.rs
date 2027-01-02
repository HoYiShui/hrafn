macro_rules! window_button_probe {
    ($element:expr, $id:expr) => {
        $element
    };
}
macro_rules! window_plot_probe {
    ($plot:expr, $($unused:tt)*) => {
        $plot
    };
}
macro_rules! progress_replay {
    ({ $($enabled:tt)* } $(else { $($disabled:tt)* })?) => { $($($disabled)*)? };
}

macro_rules! window_replay_fixture {
    (chart_probe, $item:item) => {
        #[cfg(test)]
        $item
    };
    ($($unused:tt)*) => {};
}

const PREDICTION_SOURCE: &str = "desktop_manual";
#[cfg(not(test))]
const IS_REPLAY: bool = false;

use hrafn_client::annotation;
mod api;
mod chart;
mod desktop;
mod launch;
mod palette;

fn main() {
    if cfg!(feature = "local-preview")
        && let Err(error) = desktop::state_root()
    {
        eprintln!("Cannot start Preview: {error}");
        std::process::exit(2);
    }
    launch::run(true, |_, _| {});
}
