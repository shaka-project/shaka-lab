#!/bin/bash
# Copyright 2022 Google LLC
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

# Fail on error
set -e

# Get the user ID currently logged in on the GUI.
GUI_UID=$(stat -f "%Du" /dev/console)

# Run this script as the GUI user via sudo if you're not already the GUI user.
if [[ "$EUID" != "$GUI_UID" ]]; then
  # Don't keep a working directory the GUI user can't read, such as the home
  # directory of the admin who ran this.  So run this script by its full path.
  cd /
  exec sudo -u "#$GUI_UID" /opt/shaka-lab-node/stop-services.sh
fi

# The app writes these through symlinks in /opt/shaka-lab-node.  Use the real
# files, which this user can delete.
PID_FILE=/opt/shaka-lab-node/work/shaka-lab-node.pid
CHILD_PID_FILE=/opt/shaka-lab-node/work/shaka-lab-node.child.pid

if [[ -e "$PID_FILE" ]]; then
  # The ID of launch.sh, which is also the ID of its process group, which
  # includes log-wrapper.
  PROCESS_GROUP_ID=$(cat $PID_FILE)
  # The parent process of that group, the Automator app.
  AUTOMATOR_PROCESS_ID=$(ps -o ppid= -p $PROCESS_GROUP_ID || true)

  # Kill the group, as well as the Automator app, ignoring errors.
  # The negative number is interpreted by kill as a group ID instead of a
  # process ID, so it will kill everything in the group.
  echo "Stopping services..."
  kill -s TERM -- -$PROCESS_GROUP_ID $AUTOMATOR_PROCESS_ID 2>/dev/null || true

  rm -f "$PID_FILE"
fi

if [[ -e "$CHILD_PID_FILE" ]]; then
  # The ID of the service under log-wrapper, which leads its own process group,
  # containing the Selenium nodes and everything they spawned.  log-wrapper
  # stops this group itself when it quits, but kill it here too, in case
  # log-wrapper is already gone.
  CHILD_PROCESS_GROUP_ID=$(cat $CHILD_PID_FILE)
  kill -s TERM -- -$CHILD_PROCESS_GROUP_ID 2>/dev/null || true

  rm -f "$CHILD_PID_FILE"
fi
