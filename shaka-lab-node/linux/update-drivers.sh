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

# Update all WebDrivers.  Runs on every node startup, which covers package
# installation and the daily restart.
#
# Takes an optional argument to run only one phase:
#   modules: update the node modules (npm update)
#   drivers: update the WebDrivers (webdriver-installer)
# With no argument, both phases run.  start-nodes.js runs them separately, so
# that it can connect to Android devices over adb in between.

# Fail on error.
set -e

PHASE="${1:-all}"
case "$PHASE" in
  all|modules|drivers) ;;
  *)
    echo "Usage: $0 [modules|drivers]" >&2
    exit 1
    ;;
esac

# If run as root (for example, by hand with sudo), the script
# re-launches itself as the non-root user that owns the folder.
if [[ "$EUID" == 0 ]]; then
  # NOTE: $PHASE was validated above, so it is safe to put in the command.
  exec /bin/su shaka-lab-node -s /bin/bash -c "$0 $PHASE"
  # NOTE: exec replaces the current running process, and doesn't return.
fi

# Load NVM so we can use our hermetic copy of nodejs.
export NVM_DIR=/opt/shaka-lab/nvm
. "$NVM_DIR/nvm.sh"

# Go to the install directory of shaka-lab-node.
cd /opt/shaka-lab/shaka-lab-node

if [[ "$PHASE" != drivers ]]; then
  # Update all modules to the latest version allowed by package.json.
  npm update
fi

if [[ "$PHASE" != modules ]]; then
  # Update all WebDrivers.
  ./node_modules/.bin/webdriver-installer .
fi
