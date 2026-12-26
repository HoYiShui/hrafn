macro_rules! window_plot_probe {
    ($plot:expr, $($unused:tt)*) => {
        $plot
    };
}
macro_rules! window_replay_fixture {
    ($($unused:tt)*) => {};
}

mod annotation;
mod api;
mod chart;
mod desktop;
mod launch;
mod palette;

fn main() {
    launch::run(|_, _| {});
}
