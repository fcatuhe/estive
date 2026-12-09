Follows the active Omarchy desktop theme on the daemon host and registers it in Paseo under Settings, Appearance as `Omarchy`.

The daemon reads `$XDG_STATE_HOME/omarchy/current` (`theme.name`, `theme.generation`, and `theme/colors.toml`), maps Omarchy's palette onto Paseo's theme tokens while keeping text, muted labels, and accents legible, and pushes updates to connected clients over a plugin subscription. Watching both the current theme directory and its parent catches atomic theme swaps immediately, and clients reconnect automatically if the daemon restarts.

On hosts without Omarchy state, the plugin stays quiet and registers no theme.
