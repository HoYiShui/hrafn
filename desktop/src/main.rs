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

mod annotation;
mod api;
mod chart;
mod desktop;
mod launch;
mod palette;

fn main() {
    launch::run(true, |_, _| {});
}
