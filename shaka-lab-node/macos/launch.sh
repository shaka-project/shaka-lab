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

# Starts the shaka-lab-node services, and keeps them running.  The
# shaka-lab-node app, a login item, runs this as the GUI user.
# restart-services.sh starts the app, too.
#
# This does what systemd does for the Linux service.  Every time the service
# starts, including after the daily restart or a crash, this:
#
#  1. Installs or updates NVM and Node.js.  See node-setup.sh.
#  2. Runs log-wrapper.js, which runs start-nodes.js, writes its output to the
#     log files, and exits when start-nodes.js does.
#  3. Waits a few seconds, and starts over.
#
# So Node.js is only updated between runs of the service, when none of our
# Node.js processes are running, and an update never deletes the Node.js under
# one of them.  This script is bash, rather than Node.js, for the same reason.
# (The exception is the loopback proxy, a root daemon that runs on this
# Node.js, too.  It restarts itself after an update.  See
# local-network-proxy.js.)
#
# The app only runs this script, so that changes go here, and the signed app
# bundle doesn't have to change.  See automator-app.md.

# The location of our hermetic NVM installation.
export NVM_DIR=/opt/shaka-lab-node/nvm

STDOUT_LOG=/opt/shaka-lab-node/logs/stdout.log
STDERR_LOG=/opt/shaka-lab-node/logs/stderr.log

# How long to wait, in seconds, before starting the service again after it
# exits, and before trying again when there is no usable Node.js (for example,
# after a first install, until the network is up).
RESTART_DELAY=5
SETUP_RETRY_DELAY=30

# Don't keep a working directory the GUI user can't read.
cd /

# stop-services.sh stops this script's process group, which includes
# log-wrapper.js.  This script leads that group, so its PID is the group ID.
# Nothing running as root reads this file, since the GUI user can write to it.
echo "$$" > /opt/shaka-lab-node/work/shaka-lab-node.pid

# Start from the system's default PATH, the one a login gets, rather than the
# one this inherits.  When Homebrew installs or upgrades the package, install.sh
# runs restart-services.sh, which starts the app with Homebrew's PATH.  That has
# Homebrew's internal git and curl, which only work under brew, so NVM couldn't
# install or update anything.  An admin running restart-services.sh would pass
# along their own PATH, too.
eval "$(env -i /usr/libexec/path_helper -s)"
# Add Homebrew's bin folders, for tools the nodes run, such as docker for the
# Tizen node.  (/usr/local on Intel, /opt/homebrew on Apple Silicon.)
export PATH="$PATH:/usr/local/bin:/opt/homebrew/bin"

# shellcheck source=SCRIPTDIR/../node-setup.sh
. /opt/shaka-lab-node/node-setup.sh

while true; do
  # This puts NVM's default Node.js on the PATH, for log-wrapper.js and
  # everything it runs.  A function with redirections runs in this shell, not
  # a subshell, so the PATH sticks.  This script opens the log files again for
  # everything it writes, so it never writes to a rotated log.
  if ! setup_node >>"$STDOUT_LOG" 2>>"$STDERR_LOG"; then
    warn "No usable Node.js yet." \
         "Trying again in $SETUP_RETRY_DELAY seconds." 2>>"$STDERR_LOG"
    sleep "$SETUP_RETRY_DELAY"
    continue
  fi

  # The wrapper logs the service's output, and its own messages, itself.  Its
  # own stdout and stderr go to the logs too, but only to catch a crash.
  # shellcheck disable=SC2094  # Nothing reads the logs.  Both only append.
  node /opt/shaka-lab-node/log-wrapper.js \
      "$STDOUT_LOG" "$STDERR_LOG" \
      /opt/shaka-lab-node/shaka-lab-node.child.pid \
      node /opt/shaka-lab-node/start-nodes.js \
      >>"$STDOUT_LOG" 2>>"$STDERR_LOG"
  status=$?

  echo "The service exited with status $status." \
       "Starting it again in $RESTART_DELAY seconds." >>"$STDOUT_LOG"
  sleep "$RESTART_DELAY"
done
