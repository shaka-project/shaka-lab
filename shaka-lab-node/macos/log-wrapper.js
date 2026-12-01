/* Copyright 2022 Google LLC
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

// Wrap macOS services for logging purposes.
//
// Services based on launchd for macOS can have their output redirected to a
// log file.  However, this does not rotate logs.  So this wrapper runs the
// service, and writes its stdout and stderr to log files itself, in a way that
// survives log rotation by newsyslog.
//
// newsyslog rotates a log by renaming it and creating a new, empty one.  It
// could signal us to reopen the logs, but it runs as root, and would read the
// PID to signal from a file the GUI user can write to.  So it doesn't signal
// anything (see shaka-lab-node-logrotate.conf).  Instead, before each write,
// the wrapper checks whether the log's path still leads to the file it has
// open, and if not, opens the new one.
//
// The wrapper runs the service once, and exits when the service does.
// launch.sh starts it again, after updating Node.js.  Nothing else cleans up
// after the service, so the wrapper does that too, the way systemd would on
// Linux: the service runs in its own process group, and whatever is left in
// that group when the service exits gets killed.  This matters because
// processes orphaned by the service, such as a safaridriver whose Selenium node
// was killed, can hold on to resources the next run of the service needs.
//
// The service's PID, which is also its process group ID, is written to the
// child PID file.  This lets stop-services.sh clean up the service even if the
// wrapper is already gone.
//
// References:
//  - https://serverfault.com/q/900499
//  - https://stackoverflow.com/q/71832882

const child_process = require('child_process');
const fs = require('fs');
const util = require('util');

// How long, in milliseconds, to give whatever the service left behind to stop
// after it exits, before forcing it.
const CLEANUP_TIMEOUT_MS = 5000;

// How long, in milliseconds, to give the service to stop when the wrapper is
// asked to stop, before forcing it.
const QUIT_TIMEOUT_MS = 1000;

// How long, in milliseconds, to wait for the service's output pipes to close
// once its process group is gone.
const OUTPUT_TIMEOUT_MS = 1000;

function main() {
  const args = process.argv.slice(2);
  if (args.length < 4) {
    console.log('Usage: node log-wrapper.js' +
                ' <STDOUT-LOG> <STDERR-LOG> <CHILD-PID-FILE> <COMMAND> [...]');
    console.log('Pass a blank string as a log path to ignore that stream.');
    process.exit(1);
  }

  // Extract arguments.
  const stdoutLogPath = args[0];
  const stderrLogPath = args[1];
  const childPidPath = args[2];
  const command = args[3];
  const commandArgs = args.slice(4);  // may be empty

  // Open a log file for appending.  Returns the path, the file descriptor, and
  // the identity of the file, or null if the path is blank, in which case we
  // don't log anything from this stream.
  const openLog = (path) => {
    if (!path) {
      return null;
    }

    try {
      const fd = fs.openSync(path, 'a');
      const stats = fs.fstatSync(fd);
      return {path, fd, dev: stats.dev, ino: stats.ino};
    } catch (error) {
      console.log('Failed to open file:', path);
      console.log(error);
      process.exit(1);
    }
  };

  // Write to a log, first opening it again if it was rotated: that is, if its
  // path is gone, or leads to a different file than the one we have open.
  // Write synchronously, so that nothing is still waiting to be written when
  // the wrapper exits.
  const writeToLog = (log, chunk) => {
    if (log == null) {
      return;
    }

    try {
      const stats = fs.statSync(log.path, {throwIfNoEntry: false});
      if (!stats || stats.dev != log.dev || stats.ino != log.ino) {
        fs.closeSync(log.fd);
        Object.assign(log, openLog(log.path));
      }

      fs.writeSync(log.fd, chunk);
    } catch (error) {
      console.log('Failed to write to log file:', log.path);
      console.log(error);
      process.exit(1);
    }
  };

  const stdoutLog = openLog(stdoutLogPath);
  const stderrLog = openLog(stderrLogPath);

  // Log the wrapper's own messages with the service's stdout.
  const log = (...args) => {
    if (stdoutLog) {
      writeToLog(stdoutLog, util.format(...args) + '\n');
    } else {
      console.log(...args);
    }
  };

  // The child's process group, which it leads.  This outlives the child
  // itself, so that anything it left behind can still be found and killed.
  let childGroupId = null;

  // Signal everything in the child's process group, if anything is left.
  const signalChildGroup = (signal) => {
    if (childGroupId == null) {
      return;
    }

    try {
      // The negative number is interpreted as a group ID instead of a PID.
      process.kill(-childGroupId, signal);
    } catch (error) {
      // Ignore errors if the group is already empty.
    }
  };

  const childGroupIsEmpty = () => {
    try {
      // Signal 0 checks for existence without sending anything.
      process.kill(-childGroupId, 0);
      return false;
    } catch (error) {
      return true;
    }
  };

  // Set once the child's output pipes have closed, and everything it wrote has
  // been logged.
  let childOutputClosed = false;
  let onChildOutputClosed = null;

  // Log whatever is left in the child's output pipes, then exit.  The pipes
  // close once everything in the child's process group is gone.  Don't wait
  // forever, in case something that left the group still holds them.
  const exitAfterChildOutput = (exitCode) => {
    if (childOutputClosed) {
      process.exit(exitCode);
    }
    onChildOutputClosed = () => process.exit(exitCode);
    setTimeout(() => process.exit(exitCode), OUTPUT_TIMEOUT_MS);
  };

  // Stop the child and everything it spawned, and exit with the given code.
  // Ask them to stop, and give them the given time to do so, before forcing
  // them.  Only the first call counts.
  let exiting = false;
  const stopChildGroupAndExit = (timeoutMs, exitCode) => {
    if (exiting) {
      return;
    }
    exiting = true;

    if (childGroupId == null) {
      process.exit(exitCode);
    }

    signalChildGroup('SIGTERM');
    const deadline = Date.now() + timeoutMs;
    const poll = setInterval(() => {
      if (childGroupIsEmpty() || Date.now() >= deadline) {
        clearInterval(poll);
        signalChildGroup('SIGKILL');
        exitAfterChildOutput(exitCode);
      }
    }, 100);
  };

  const child = child_process.spawn(command, commandArgs, {
    // Ignore stdin, but capture stdout and stderr as pipes.
    stdio: ['ignore', 'pipe', 'pipe'],
    // Put the child in its own process group, so that we can find and kill
    // everything it spawned, even after the child itself is gone.
    detached: true,
  });

  if (child.pid != null) {
    childGroupId = child.pid;
    try {
      fs.writeFileSync(childPidPath, child.pid.toString() + '\n');
    } catch (error) {
      log('Failed to write child PID file:', childPidPath);
      log(error);
    }
  }

  child.once('error', (error) => {
    log('Failed to spawn child process!');
    log(error);
    // If it never started, there will be no 'exit' event.
    if (child.pid == null) {
      process.exit(1);
    }
  });
  child.once('spawn', () => {
    log('Child process started:', [command].concat(commandArgs));
  });

  child.stdout.on('data', (chunk) => writeToLog(stdoutLog, chunk));
  child.stderr.on('data', (chunk) => writeToLog(stderrLog, chunk));
  child.stdout.resume();
  child.stderr.resume();

  // 'close' comes after the child has exited and its output pipes have closed,
  // which is after the last 'data' event.
  child.once('close', () => {
    childOutputClosed = true;
    if (onChildOutputClosed) {
      onChildOutputClosed();
    }
  });

  child.once('exit', (code, signal) => {
    log(`Child process exited with code ${code}, signal ${signal}.`);

    // Stop anything the child left behind, then exit with the child's status,
    // so that launch.sh can start the service again.
    stopChildGroupAndExit(CLEANUP_TIMEOUT_MS, code == null ? 1 : code);
  });

  // Handle termination signals to quit gracefully.
  const quit = () => {
    log('Quitting log-wrapper.');
    stopChildGroupAndExit(QUIT_TIMEOUT_MS, 0);
  };

  process.once('SIGINT', quit);
  process.once('SIGTERM', quit);

  // When _this_ process stops...
  process.once('exit', () => {
    log('Exiting.');

    // Stop the child and anything it spawned, if they're still running.
    signalChildGroup('SIGTERM');
  });
}

main();
