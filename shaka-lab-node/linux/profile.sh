# shellcheck shell=sh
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

# Puts Shaka Lab Node's default Node.js on every user's PATH.  Installed to
# /etc/profile.d, which login shells source, so this must be POSIX sh.
#
# The entry goes last, so a user's own Node.js (from their own NVM, for
# example) still comes first.  The service keeps "current" pointed at the
# default Node.js.  See node-setup.sh.

shaka_lab_node_bin=/opt/shaka-lab/nvm/current/bin
case ":$PATH:" in
  *":$shaka_lab_node_bin:"*) ;;
  *) PATH="$PATH:$shaka_lab_node_bin" ;;
esac
unset shaka_lab_node_bin
