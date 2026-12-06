#!/bin/sh
# Loads the automatic builder's AppArmor profile on a CI runner, the way the installer does on a real server, so the build tests run
# rootless BuildKit under the same confinement. Ubuntu's AppArmor stops BuildKit under Docker's default profile ("failed to share mount
# point: /: permission denied"). The profile is read from install/install.sh, so there is one copy of it.
# Usage: sh scripts/builder-apparmor.sh <profile name>, then run the tests with CAMP_BUILDER_APPARMOR=<profile name>.
set -eu
name="${1:?usage: builder-apparmor.sh <profile name>}"
here="$(dirname "$0")"
profile="$(awk '/^install_builder_apparmor\(\)/ { fn = 1 } fn && /<<.EOF.$/ { on = 1; next } on && /^EOF$/ { exit } on' "$here/../install/install.sh")"
case "$profile" in *"profile @NAME@"*) ;; *) echo "builder-apparmor.sh: no AppArmor profile found in install/install.sh (install_builder_apparmor)" >&2; exit 1 ;; esac
printf '%s\n' "$profile" | sed "s/@NAME@/$name/" | sudo tee "/etc/apparmor.d/$name" > /dev/null
sudo apparmor_parser -r -W "/etc/apparmor.d/$name"
echo "AppArmor profile $name loaded"
