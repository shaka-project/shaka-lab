#!/bin/bash
# Copyright 2026 Google LLC
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

# Installs shaka-lab-gateway-client on macOS.  Homebrew runs this as root from
# the Cask's preflight_steps.
#
# Usage: install.sh <path to shaka-lab source>

# Fail on error
set -e

source_root="$1"
destination="/opt/shaka-lab-gateway-client"
homes_plist="/Library/LaunchDaemons/io.github.shaka-project.shaka-lab-gateway-client.create-lab-homes.plist"

# Commands to join the domain will fail if we're already in it, so check.
domain=$(dsconfigad -show | awk '/Active Directory Domain/{print $NF}')
echo "Current domain = \"$domain\""

if [[ "$domain" == "lab.shaka" ]]; then
  echo "Already a member of the Shaka Lab domain."
else
  # Perform a one-time time sync, since this is critical for joining AD.
  # In contrast, shaka-lab-recommended-settings will set ongoing time sync.
  sntp -sS time.apple.com

  echo "Joining Shaka Lab domain via Shaka Lab Gateway."
  echo "When prompted for \"Administrator's Password\", enter your Active Directory Administrator password."
  # Homebrew's sudo starts this in the background of its own terminal, where
  # dsconfigad's password prompt echoes.  Changing a terminal setting gets
  # this script stopped, and then sudo moves it to the foreground and
  # continues it.  So first make a change that changes nothing, ignoring the
  # "Interrupted system call" it fails with when that happens.  Then dsconfigad
  # prompts from the foreground, without echo.
  stty "$(stty -g < /dev/tty)" < /dev/tty 2>/dev/null || true
  dsconfigad -domain lab.shaka -u Administrator
  echo "Successfully joined the Shaka Lab domain!"
fi

# Let lab users SSH in and out with Kerberos tickets instead of passwords.
# Binding to the domain above already created this machine's host keys in
# /etc/krb5.keytab.  sshd starts fresh for each connection, so these take
# effect without a restart.  Install these first, so that a failure in a later
# step doesn't leave the machine without Kerberos SSH.
install -m 644 "$source_root/shaka-lab-gateway-client/macos/sshd.conf" \
    /etc/ssh/sshd_config.d/200-shaka-lab-gateway-client.conf
install -m 644 "$source_root/shaka-lab-gateway-client/macos/ssh.conf" \
    /etc/ssh/ssh_config.d/200-shaka-lab-gateway-client.conf

# Group names below are plain, without the "LAB\" prefix.  Some Macs have
# stopped resolving prefixed names, even though they still report records with
# that prefix.  Plain names resolve either way.

# Give lab admins local admin rights, including sudo, as the Linux client
# does.  This replaces any other admin groups set for the domain.
dsconfigad -groups labadmins

# Allow lab users to log in over SSH.  When Remote Login is limited to certain
# users, macOS keeps that list in the group com.apple.access_ssh.  If that
# group doesn't exist, Remote Login is already open to all users.  Skip adding
# labusers if it's already nested there, as on a reinstall.  (checkmember only
# checks users, so compare the nested group IDs.)
if dscl . -read /Groups/com.apple.access_ssh &>/dev/null; then
  labusers_guid=$(dscl /Search -read /Groups/labusers GeneratedUID | awk '{print $NF}')
  if [[ -n "$labusers_guid" ]] &&
      dscl . -read /Groups/com.apple.access_ssh NestedGroups 2>/dev/null |
      grep -qF "$labusers_guid"; then
    echo "Lab users can already log in over SSH."
  else
    dseditgroup -o edit -a labusers -t group com.apple.access_ssh
  fi
fi

# Don't register this machine's addresses in DNS.  The gateway's DNS zone is
# generated from the lab config and refuses updates, so every attempt fails and
# fills the gateway's logs.  dsconfigad can't turn these updates off, only
# limit them to certain interfaces, so limit them to loopback, which never has
# a lab address.
dsconfigad -restrictDDNS lo0

# Install the uninstall script outside of the tap.  Homebrew uninstalls from
# its own saved copy of the Cask, which can't find files in the tap.
mkdir -p "$destination"
install -m 755 "$source_root/shaka-lab-gateway-client/macos/uninstall.sh" "$destination/"

# Install and load the LaunchDaemon that creates home directories for lab
# users.  macOS only creates them on GUI login, and lab users log in over SSH.
# See create-lab-homes.sh.
install -m 755 "$source_root/shaka-lab-gateway-client/macos/create-lab-homes.sh" "$destination/"
install -m 644 "$source_root/shaka-lab-gateway-client/macos/io.github.shaka-project.shaka-lab-gateway-client.create-lab-homes.plist" "$homes_plist"
# Reload it.  Tolerate "not loaded" on a first install.
launchctl bootout system "$homes_plist" 2>/dev/null || true
launchctl bootstrap system "$homes_plist"
