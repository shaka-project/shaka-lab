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

/**
 * @fileoverview
 * Reads Shaka Lab Node config file and node templates, then launches the
 * necessary Selenium node processes.
 */

const child_process = require('child_process');
const fs = require('fs');
const net = require('net');
const {setTimeout: sleep} = require('timers/promises');

// Default: linux settings
let configPath = '/etc/shaka-lab-node-config.yaml';
let shakaLabNodePath = '/opt/shaka-lab/shaka-lab-node';
let workingDirectory = '/opt/shaka-lab/shaka-lab-node';
let updateDrivers = `${shakaLabNodePath}/update-drivers.sh`;
let classPathSeparator = ':';
let exe = '';
let cmd = '';
let javaCommand = 'java';

if (process.platform == 'win32') {
  configPath = 'c:/ProgramData/shaka-lab-node/shaka-lab-node-config.yaml';
  shakaLabNodePath = 'c:/ProgramData/chocolatey/lib/shaka-lab-node';
  workingDirectory = 'c:/ProgramData/shaka-lab-node/';
  updateDrivers = `${shakaLabNodePath}/update-drivers.cmd`;
  classPathSeparator = ';';
  exe = '.exe';
  cmd = '.cmd';
  javaCommand = 'java.exe';
} else if (process.platform == 'darwin') {
  configPath = '/etc/shaka-lab-node-config.yaml';
  shakaLabNodePath = '/opt/shaka-lab-node';
  // The only part of the install that the service's user can write to.  The
  // rest belongs to root, which runs some of it.
  workingDirectory = '/opt/shaka-lab-node/work';
  updateDrivers = `${shakaLabNodePath}/update-drivers.sh`;
}

// Paths derived from the OS-specific ones above.
const templatesPath = `${shakaLabNodePath}/node-templates.yaml`;
const genericWebdriverServerJarPath =
    `${workingDirectory}/node_modules/generic-webdriver-server/GenericWebDriverProvider.jar`;
const seleniumStandaloneJarPath =
    `${shakaLabNodePath}/selenium-server-standalone-3.141.59.jar`;

// The longest we will wait for each phase of the driver update script before
// giving up on it.  The script runs "npm update" and then downloads up to a
// handful of drivers, so it is normally a matter of seconds to a couple of
// minutes.  Anything beyond this is a hang, not slowness.
const UPDATE_DRIVERS_TIMEOUT_MS = 10 * 60 * 1000;

// The port adb uses for network devices when none is given.
const ADB_DEFAULT_PORT = 5555;

// The longest we will wait for any one adb command.  Each one is either a
// quick local query or a short exchange with a device on the local network, so
// this is generous.  It exists because adb can stop answering without ever
// failing, for example while a device is wedged.
const ADB_COMMAND_TIMEOUT_MS = 15 * 1000;

// How long to wait at startup for each adb device to come online before
// updating drivers.  A device that isn't ready by then doesn't block startup.
// It just misses this driver update, and the keepalive keeps trying to connect
// it.  A single adb command can still run up to its own timeout past this.
const ADB_STARTUP_WAIT_MS = 15 * 1000;

// How often to check on adb devices, and reconnect any that dropped.  The check
// itself sends a little traffic to each device, which helps keep idle
// connections alive.
const ADB_KEEPALIVE_INTERVAL_MS = 60 * 1000;

// How often to look for safaridriver processes that Selenium has lost track of
// on macOS, and for Safari instances that would block Safari sessions.  See
// reapSupersededSafariDrivers() and killNonAutomationSafari().
const SAFARIDRIVER_REAP_INTERVAL_MS = 60 * 1000;

// Common, repeated options for child_process.spawn().
const spawnOptions = {
  // Run from the package's working directory.
  cwd: workingDirectory,
  // Ignore stdin, pass stdout and stderr to the parent process.
  stdio: ['ignore', 'inherit', 'inherit'],
  // Make sure children are attached to the parent.
  detached: false,
};

/**
 * Access a required field from config, and validate its presence.
 *
 * @param {Object<string, *>} config
 * @param {string} path Path to the config file
 * @param {string} field The required field name
 * @param {string} prefix A prefix for the field name, a path to a nested field
 * @return {*}
 */
function requiredField(config, path, field, prefix='') {
  if (!config || !(field in config)) {
    console.error(`Missing required field "${prefix}${field}" in ${path}`);
    process.exit(1);
  }
  return config[field];
}

/**
 * Get a config template, and validate its presence.
 *
 * @param {Array<Object>} templates
 * @param {string} templateName
 * @return {Object}
 */
function getTemplate(templates, templateName) {
  if (!(templateName in templates)) {
    console.error(
        `Unknown template "${templateName}" in ${configPath},` +
        ` not defined in ${templatesPath}`);
    process.exit(1);
  }

  return templates[templateName];
}

/**
 * Access a required param from a node config, and validate its presence.
 *
 * @param {Object} nodeConfig
 * @param {string} templateName
 * @param {string} paramName
 * @return {string}
 */
function requiredParam(nodeConfig, templateName, paramName) {
  if (!nodeConfig.params || !(paramName in nodeConfig.params)) {
    console.error(
        `Required param "${paramName}" missing in instantiation` +
        ` of template "${templateName}" in ${configPath}.`);
    process.exit(1);
  }

  return nodeConfig.params[paramName];
}

/**
 * @param {string} paramSpec
 * @return {[string, string]}
 */
function parseOptionalParamSpec(paramSpec) {
  // remove leading '?', split by optional '='
  const paramSpecParts = paramSpec.substr(1).split('=');

  const paramName = paramSpecParts.shift();
  const defaultValue = paramSpecParts.length ? paramSpecParts.join('=') : '';
  return [paramName, defaultValue];
}

/**
 * Access an optional param from a node config, or return a blank default.
 *
 * @param {Object} nodeConfig
 * @param {string} paramName
 * @param {string} defaultValue
 * @return {string}
 */
function optionalParam(nodeConfig, paramName, defaultValue) {
  if (nodeConfig.params && paramName in nodeConfig.params) {
    return nodeConfig.params[paramName];
  }
  return defaultValue;
}

/**
 * Calculate the number of milliseconds until the next occurrence of a specific
 * UTC time.
 *
 * @param {string} utcTimeStr A time in "HH:MM" format (UTC)
 * @return {number}
 */
function getMsUntilNextOccurrence(utcTimeStr) {
  const parts = utcTimeStr.split(':');
  if (parts.length != 2) {
    console.error(`Invalid daily_restart time format: "${utcTimeStr}". ` +
                  'Expected "HH:MM".');
    process.exit(1);
  }
  const hours = parseInt(parts[0], 10);
  const minutes = parseInt(parts[1], 10);
  if (isNaN(hours) || isNaN(minutes) ||
      hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    console.error(`Invalid daily_restart time: "${utcTimeStr}".`);
    process.exit(1);
  }

  const now = new Date();
  const next = new Date(now);
  next.setUTCHours(hours, minutes, 0, 0);
  if (next <= now) {
    next.setUTCDate(next.getUTCDate() + 1);
  }
  return next.getTime() - now.getTime();
}

/**
 * Substitute parameters (such as "$exe") into a config's string value.
 *
 * @param {string} string
 * @param {Object<string, string>} params
 * @return {string}
 */
function substituteParams(string, params) {
  // Don't touch non-strings.
  if (typeof string != 'string') {
    return string;
  }

  for (const key in params) {
    const value = params[key];
    const regex = new RegExp('\\$\\b' + key + '\\b');
    string = string.replace(regex, value);
  }
  return string;
}

/**
 * On Windows, forcibly kill a child process and everything below it.
 *
 * taskkill /T covers the tree and /F forces it.  This is synchronous, since
 * some callers run from a 'process.exit' handler.
 *
 * Throws if taskkill fails, which includes when the process is already gone.
 *
 * @param {ChildProcess} child
 */
function killWindowsProcessTree(child) {
  const root = process.env.SystemRoot || 'C:\\Windows';
  const taskkill = `${root}\\System32\\taskkill.exe`;
  child_process.execFileSync(
      taskkill, ['/pid', child.pid.toString(), '/t', '/f'],
      {stdio: 'ignore'});
}

/**
 * Stop all child processes.
 *
 * @param {Array<ChildProcess>} processes
 */
function stopAllProcesses(processes) {
  for (const child of processes) {
    if (child.exitCode != null) {
      // Already exited.  Nothing to stop.
      continue;
    }

    try {
      if (process.platform == 'win32') {
        // On Windows, java runs behind a Chocolatey shim, so the real JVM is a
        // grandchild of this process.  child.kill() would terminate only the
        // shim and orphan the rest of the tree.
        killWindowsProcessTree(child);
      } else {
        // On other platforms, java is the direct child, and anything it leaves
        // behind (such as WebDriver servers) is cleaned up once this process
        // exits: by systemd on Linux, and by log-wrapper on macOS.
        child.kill();
      }
    } catch (error) {
      // Ignore errors if the process is already dead.  On Windows, taskkill
      // exits non-zero (which execFileSync throws on) when the PID is already
      // gone; that's expected and harmless here.
    }
  }
}

/**
 * Forcibly kill the driver update script and everything it spawned.
 *
 * NOTE: This is only correct for a child spawned by runDriverUpdate() below,
 * which puts the script at the root of its own tree (a shell on Windows, its
 * own process group elsewhere).  Do not use it on the node processes, which
 * are deliberately kept in our own process group.
 *
 * @param {ChildProcess} child
 */
function killDriverUpdate(child) {
  try {
    if (process.platform == 'win32') {
      // The direct child is a shell, and npm and the driver installer run
      // below it.  child.kill() would terminate only the shell and orphan the
      // rest, which is how we ended up with a stray webdriver-installer
      // holding the service hostage in the first place.
      killWindowsProcessTree(child);
    } else {
      // The script leads its own process group, so a negative PID signals the
      // whole group, including npm and the driver installer.
      process.kill(-child.pid, 'SIGKILL');
    }
  } catch (error) {
    // Ignore errors if the process is already dead.  On Windows, taskkill
    // exits non-zero (which execFileSync throws on) when the PID is already
    // gone; that's expected and harmless here.
  }
}

/**
 * Run one phase of the driver update script, and wait for it to finish.
 *
 * The script talks to package registries, driver CDNs, attached devices, and
 * OS services, none of which are guaranteed to answer.  If one of them never
 * does, the service never finishes starting and sits there wedged, with
 * nothing in the logs to say why.  Enforce a timeout so that the service
 * manager gets a failure it can act on and restarts us.
 *
 * @param {string} phase "modules" to update the node modules, or "drivers" to
 *   update the WebDrivers.
 * @return {!Promise}
 */
function runDriverUpdate(phase) {
  return new Promise((resolve, reject) => {
    const updateSpawnOptions = Object.assign({}, spawnOptions);
    let child;
    if (process.platform == 'win32') {
      // To run the .cmd script in the latest nodejs, you must pass shell=true.
      // With shell=true, nodejs joins the arguments into one command line
      // anyway, and warns about passing them separately, so build the command
      // line here.  The phase is one of our own fixed strings.
      updateSpawnOptions.shell = true;
      child = child_process.spawn(
          `${updateDrivers} ${phase}`, updateSpawnOptions);
    } else {
      // Put the script in its own process group, so that a timeout can take
      // down everything it spawned and not just the script itself.
      updateSpawnOptions.detached = true;
      child = child_process.spawn(updateDrivers, [phase], updateSpawnOptions);
    }

    const timeoutSeconds = UPDATE_DRIVERS_TIMEOUT_MS / 1000;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      console.error(
          `Driver update (${phase}) has not finished after ` +
          `${timeoutSeconds}s.  Killing it.`);
      killDriverUpdate(child);
    }, UPDATE_DRIVERS_TIMEOUT_MS);

    child.once('error', (error) => {
      clearTimeout(timer);
      // Hopefully this error object has enough context without us needing to
      // write a custom message or wrap the Error object in any way.  We
      // haven't triggered this in the wild yet.
      reject(error);
    });

    child.once('exit', (code, signal) => {
      clearTimeout(timer);

      if (timedOut) {
        reject(new Error(
            `Driver update (${phase}) timed out after ${timeoutSeconds}s`));
      } else if (code) {
        reject(new Error(
            `Driver update (${phase}) failed with exit code ${code}`));
      } else if (signal) {
        reject(new Error(
            `Driver update (${phase}) was killed by signal ${signal}`));
      } else {
        resolve();
      }
    });
  });
}

/**
 * Kill any Safari automation processes left over from a previous run.
 *
 * Safari allows only one automation session at a time.  If a safaridriver
 * outlives the Selenium node that spawned it, it can keep Safari tied up, and
 * then every new Safari session fails.  Nothing legitimate should be using
 * Safari automation before our nodes start, so clear it all out.
 *
 * This only touches processes owned by the current user, which is the GUI user
 * the service runs as, so it does not need root.
 */
function killStaleSafariAutomation() {
  const uid = process.getuid().toString();
  const pkillArgsList = [
    // The WebDriver servers.
    ['-u', uid, '-x', 'safaridriver'],
    // The Safari instances they launched.  The --automation flag distinguishes
    // these from Safari instances a person opened.  It comes after other
    // arguments, such as "-ApplePersistenceIgnoreStateQuietly YES".
    ['-u', uid, '-f',
      '/Safari\\.app/Contents/MacOS/Safari .*--automation( |$)'],
    ['-u', uid, '-f',
      '/Safari Technology Preview\\.app/Contents/MacOS/' +
      'Safari Technology Preview .*--automation( |$)'],
  ];

  for (const pkillArgs of pkillArgsList) {
    try {
      child_process.execFileSync('pkill', pkillArgs, {stdio: 'ignore'});
    } catch (error) {
      // pkill exits non-zero when there are no matches, which execFileSync
      // throws on.  Nothing to clean up.
    }
  }
}

/**
 * Kill any Safari that was not launched for automation.
 *
 * When a new session starts, safaridriver connects to a Safari that is already
 * running, if there is one, rather than launching its own.  A Safari a person
 * opened, or one macOS reopened at login, rejects that session because it was
 * not launched for automation.  safaridriver doesn't pass that error along.
 * It waits until it times out, so every Safari session hangs for as long as
 * that Safari keeps running.
 *
 * Only call this when a Safari node is configured, since it closes a Safari
 * someone may be using.  Like killStaleSafariAutomation(), this only touches
 * processes owned by the current user.  Safari instances launched for
 * automation are left alone, so this is safe to call while sessions run.
 */
function killNonAutomationSafari() {
  const uid = process.getuid().toString();
  const apps = ['Safari', 'Safari Technology Preview'];

  for (const app of apps) {
    // Match the app's main executable, with or without arguments, and not its
    // helper processes.
    const executable = `${app}.app/Contents/MacOS/${app}`.replace(/\./g, '\\.');
    let pgrepOutput;
    try {
      pgrepOutput = child_process.execFileSync(
          'pgrep', ['-u', uid, '-l', '-f', `/${executable}( |$)`],
          {encoding: 'utf8'});
    } catch (error) {
      // pgrep exits non-zero when there are no matches, which execFileSync
      // throws on.  Nothing to clean up.
      continue;
    }

    // Each line is a PID and the full command line.
    for (const line of pgrepOutput.split('\n')) {
      const match = line.match(/^(\d+) (.*)$/);
      if (!match || /\s--automation(\s|$)/.test(match[2])) {
        continue;
      }

      const pid = Number(match[1]);
      console.log(`Killing ${app} ${pid}, which was not launched for ` +
          'automation and would block Safari sessions.');
      try {
        process.kill(pid, 'SIGTERM');
      } catch (error) {
        // Ignore errors if the process is already dead.
      }
    }
  }
}

/**
 * Parse an elapsed time from ps, in the format [[dd-]hh:]mm:ss, into seconds.
 *
 * @param {string} etime
 * @return {number}
 */
function parseElapsedSeconds(etime) {
  const [days, time] = etime.includes('-') ? etime.split('-') : ['0', etime];
  const seconds = time.split(':').reduce(
      (total, part) => total * 60 + Number(part), 0);
  return Number(days) * 24 * 60 * 60 + seconds;
}

/**
 * Kill safaridriver processes that Selenium has lost track of.
 *
 * Selenium 3.141.59 leaks safaridriver in two ways:
 *
 *  1. When a session times out, Selenium asks safaridriver to delete the
 *     session before stopping safaridriver, and waits for an answer with no
 *     timeout.  If Safari hung during the session, the answer never comes, so
 *     safaridriver is never stopped, and Safari stays paired with the dead
 *     session.  Since the node has only one thread for cleaning up sessions,
 *     no other session is ever cleaned up either.
 *  2. When a new session fails, Selenium stops its safaridriver for only some
 *     kinds of errors.  While Safari is still paired with the dead session
 *     from #1, every new session fails with "already paired", which is not one
 *     of those, so each attempt leaves another safaridriver behind.
 *
 * Safari allows only one automation session at a time, so the newest
 * safaridriver under each Safari node is the only one that can be doing
 * anything useful.  Any older ones were leaked in one of the ways above.
 * Killing them also frees up Selenium's cleanup thread and Safari itself,
 * since the request Selenium was stuck on fails once safaridriver is gone.
 *
 * TODO: Remove this after upgrading to Selenium 4, which puts a timeout on the
 * request in #1, and stops the driver on any failure in #2.
 *
 * @param {Array<ChildProcess>} processes The Selenium node processes.
 */
function reapSupersededSafariDrivers(processes) {
  const nodePids = new Set(processes.map((child) => child.pid));

  let psOutput;
  try {
    psOutput = child_process.execFileSync(
        'ps', ['-A', '-o', 'pid=,ppid=,etime=,comm='], {encoding: 'utf8'});
  } catch (error) {
    console.log('Failed to list processes:', error);
    return;
  }

  // The safaridriver processes under each Selenium node, keyed by node PID.
  // Grouping by node keeps Safari and Safari Technology Preview separate,
  // since each has its own node and its own automation session.
  const driversByNode = new Map();
  for (const line of psOutput.split('\n')) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    if (!match) {
      continue;
    }

    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const elapsedSeconds = parseElapsedSeconds(match[3]);
    const command = match[4];
    if (!nodePids.has(ppid) || !/(^|\/)safaridriver$/.test(command)) {
      continue;
    }

    if (!driversByNode.has(ppid)) {
      driversByNode.set(ppid, []);
    }
    driversByNode.get(ppid).push({pid, elapsedSeconds});
  }

  for (const [nodePid, drivers] of driversByNode) {
    // Newest first.  Drivers started in the same second are ordered by PID.
    drivers.sort((a, b) =>
      (a.elapsedSeconds - b.elapsedSeconds) || (b.pid - a.pid));

    for (const driver of drivers.slice(1)) {
      console.log(
          `Killing superseded safaridriver ${driver.pid} ` +
          `(started ${driver.elapsedSeconds}s ago by node ${nodePid}).`);
      try {
        process.kill(driver.pid, 'SIGTERM');
      } catch (error) {
        // Ignore errors if the process is already dead.
      }
    }
  }
}

/**
 * Read the list of devices to connect to over adb from the config, as adb
 * serials.
 *
 * The serial of a network device is the "host:port" that "adb connect" was
 * given, so we add the default port to any entry without one.  Using the
 * serial lets us address each device explicitly with "adb -s".
 *
 * @param {Object<string, *>} config
 * @return {!Array<string>}
 */
function getAdbSerials(config) {
  const targets = config['adb-connect'];
  if (targets == null) {
    return [];
  }

  if (!Array.isArray(targets) ||
      !targets.every((target) => typeof target == 'string' && target)) {
    console.error(
        `Field "adb-connect" in ${configPath} must be a list of hostnames.`);
    process.exit(1);
  }

  return targets.map((target) =>
    /:\d+$/.test(target) ? target : `${target}:${ADB_DEFAULT_PORT}`);
}

/**
 * Forcibly kill an adb command that has stopped answering.
 *
 * @param {ChildProcess} child
 */
function killAdb(child) {
  // Tear down the pipes first, so that nothing left holding them open can keep
  // us waiting on them.
  child.stdout.destroy();
  child.stderr.destroy();

  try {
    if (process.platform == 'win32') {
      // On Windows, adb runs behind a Chocolatey shim, so the real adb is a
      // grandchild of this process.  child.kill() would terminate only the
      // shim.
      killWindowsProcessTree(child);
    } else {
      child.kill('SIGKILL');
    }
  } catch (error) {
    // Ignore errors if the process is already dead.
  }
}

/**
 * Run an adb command and wait for it to finish, with a timeout.
 *
 * This never throws.  The result says whether the command succeeded, along
 * with its output, or the reason it failed, on one line for the log.
 *
 * @param {!Array<string>} args
 * @return {!Promise<{ok: boolean, output: string}>}
 */
function runAdb(args) {
  return new Promise((resolve) => {
    const child = child_process.spawn(`adb${exe}`, args, {
      cwd: workingDirectory,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: Object.assign({}, process.env, {
        // If this command starts the adb server, stop the server from
        // connecting devices it discovers over mDNS on its own.  A device
        // paired for wireless debugging would otherwise show up a second time
        // under another serial, and with more than one device, every adb
        // command without "-s" fails, including the one webdriver-installer
        // uses to find the version of Chrome.  "0" disables this entirely.
        // An operator can still override this in the service's environment.
        ADB_MDNS_AUTO_CONNECT: process.env.ADB_MDNS_AUTO_CONNECT || '0',
      }),
    });

    let output = '';
    child.stdout.on('data', (data) => output += data);
    child.stderr.on('data', (data) => output += data);

    let finished = false;
    const finish = (ok, message) => {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(timer);
      resolve({ok, output: message.trim().replace(/\s*\n\s*/g, '; ')});
    };

    const timer = setTimeout(() => {
      finish(false, `timed out after ${ADB_COMMAND_TIMEOUT_MS / 1000}s`);
      killAdb(child);
    }, ADB_COMMAND_TIMEOUT_MS);

    child.once('error', (error) => {
      finish(false, error.code == 'ENOENT' ? 'adb not found' : error.message);
    });

    child.once('close', (code, signal) => {
      const status = signal ? `killed by ${signal}` : `exit code ${code}`;
      finish(code == 0, output.trim() || status);
    });
  });
}

/**
 * Log the status of an adb device, but only when it has changed, so that a
 * device that stays offline doesn't fill the log.
 *
 * @param {string} serial
 * @param {!Map<string, string>} statuses The last status logged per device.
 * @param {string} status
 */
function logAdbStatus(serial, statuses, status) {
  if (statuses.get(serial) != status) {
    statuses.set(serial, status);
    console.log(`adb: ${serial} ${status}.`);
  }
}

/**
 * Check whether an adb device is connected and responding.
 *
 * @param {string} serial
 * @return {!Promise<{ok: boolean, output: string}>}
 */
function probeAdbDevice(serial) {
  return runAdb(['-s', serial, 'shell', 'true']);
}

/**
 * Check that an adb device is connected and responding, and reconnect it if
 * it isn't.
 *
 * A device that is responding is never disconnected, so this can't interrupt
 * a session that is using it.
 *
 * @param {string} serial
 * @param {!Map<string, string>} statuses The last status logged per device.
 * @return {!Promise<boolean>} True if the device was already responding.
 */
async function checkAdbDevice(serial, statuses) {
  const probe = await probeAdbDevice(serial);
  if (probe.ok) {
    logAdbStatus(serial, statuses, 'is connected');
    return true;
  }

  // Drop any stale connection first.  A device that is still listed but not
  // responding (offline, for example) would otherwise make "adb connect" say
  // it is already connected, and do nothing.  This is harmless for a device
  // that isn't listed at all.
  await runAdb(['disconnect', serial]);
  const connect = await runAdb(['connect', serial]);
  logAdbStatus(
      serial, statuses,
      `is not responding (${probe.output}), reconnecting (${connect.output})`);
  return false;
}

/**
 * Connect to adb devices at startup, and wait a little while for them to come
 * online.
 *
 * This runs before the WebDriver update, which asks the device for its version
 * of Chrome to choose a matching driver.  A device that doesn't come online in
 * time is left to the keepalive, and startup carries on without it.
 *
 * @param {!Array<string>} serials
 * @param {!Map<string, string>} statuses The last status logged per device.
 */
async function connectAdbDevices(serials, statuses) {
  // Start the adb server now, so that it is the one belonging to this service
  // and its user.  That user has access to USB devices, and the server is
  // shared by everyone on this host, including chromedriver.
  const server = await runAdb(['start-server']);
  if (!server.ok) {
    console.log(`adb: Failed to start the adb server (${server.output}).`);
    return;
  }

  for (const serial of serials) {
    // The wait includes the connection attempt itself, so that a device that
    // doesn't answer at all costs no more than this.
    const deadline = Date.now() + ADB_STARTUP_WAIT_MS;

    if (await checkAdbDevice(serial, statuses)) {
      continue;
    }

    // A new connection can take a moment to come online.
    while (Date.now() < deadline) {
      await sleep(1000);
      if ((await probeAdbDevice(serial)).ok) {
        logAdbStatus(serial, statuses, 'is connected');
        break;
      }
    }

    if (statuses.get(serial) != 'is connected') {
      console.log(
          `adb: ${serial} is not online after ` +
          `${ADB_STARTUP_WAIT_MS / 1000}s.  Continuing without it.`);
    }
  }
}

/**
 * Check on adb devices periodically, and reconnect any that dropped.
 *
 * @param {!Array<string>} serials
 * @param {!Map<string, string>} statuses The last status logged per device.
 */
function keepAdbDevicesConnected(serials, statuses) {
  // Each round is scheduled when the last one finishes, so that rounds never
  // overlap, even if adb is slow to answer.
  setTimeout(async () => {
    try {
      for (const serial of serials) {
        await checkAdbDevice(serial, statuses);
      }
    } catch (error) {
      // Not expected, but don't let one bad round take down the nodes or stop
      // the keepalive.
      console.log('adb: Keepalive failed:', error);
    }
    keepAdbDevicesConnected(serials, statuses);
  }, ADB_KEEPALIVE_INTERVAL_MS);
}

/**
 * Find distinct TCP ports that are free on all interfaces.
 *
 * The ports are only reserved while this runs, so something else could take
 * one before the node binds it.  If that happens, the node fails to start and
 * exits, and the service restarts us with fresh ports.
 *
 * @param {number} count
 * @return {!Promise<!Array<number>>}
 */
async function findFreePorts(count) {
  // Hold every port open until we have them all, so that they are distinct.
  const servers = [];
  try {
    for (let i = 0; i < count; i++) {
      const server = net.createServer();
      servers.push(server);
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, resolve);
      });
    }
    return servers.map((server) => server.address().port);
  } finally {
    await Promise.all(servers.map(
        (server) => new Promise((resolve) => server.close(() => resolve()))));
  }
}

/**
 * Read configs and templates, and start Selenium nodes as child processes.
 * This parent process will monitor the child processes, and shut them all down
 * if one fails.  The background service system of the OS will log this and
 * restart this parent process as needed.
 */
async function main() {
  if (process.platform == 'darwin') {
    killStaleSafariAutomation();
  }

  // Update node modules on startup.  This installs our requirements, such as
  // js-yaml, which we don't load until we need it below.
  await runDriverUpdate('modules');

  // The driver update installs node modules in the working directory, which
  // on Windows and macOS is not where this script lives.
  const yaml =
      require(require.resolve('js-yaml', {paths: [workingDirectory]}));

  const templates = yaml.load(fs.readFileSync(templatesPath, 'utf8'));
  const config = yaml.load(fs.readFileSync(configPath, 'utf8'));

  // Connect to devices over adb before updating WebDrivers, so that the driver
  // for Chrome on Android can match the version on the device.
  const adbSerials = getAdbSerials(config);
  const adbStatuses = new Map();
  if (adbSerials.length) {
    await connectAdbDevices(adbSerials, adbStatuses);
  }

  // Update WebDrivers on startup.
  await runDriverUpdate('drivers');

  const hub = requiredField(config, configPath, 'hub');
  const host = config['host'];
  const nodeConfigs = requiredField(config, configPath, 'nodes');
  const nodeCommands = [];
  let hasSafariNode = false;

  // With a host configured, we choose each node's port ourselves, so that we
  // can tell the hub where to find it.  See where the ports are used below.
  const ports = host ? await findFreePorts(nodeConfigs.length) : [];

  // Process the node configs and build a list of commands to launch.
  for (const [index, nodeConfig] of nodeConfigs.entries()) {
    const templateName = requiredField(
        nodeConfig, configPath, 'template', 'nodes[].');
    const template = getTemplate(templates, templateName);

    // Prepare template parameters.
    const params = {};
    if (template.params) {
      for (let paramName of template.params) {
        const optional = paramName.startsWith('?');

        if (optional) {
          let defaultValue;
          [paramName, defaultValue] = parseOptionalParamSpec(paramName);

          params[paramName] = optionalParam(
              nodeConfig, paramName, defaultValue);
        } else {
          params[paramName] = requiredParam(
              nodeConfig, templateName, paramName);
        }
      }
    }

    // Add platform-specific extensions to the params.
    params['exe'] = exe;
    params['cmd'] = cmd;

    const genericWebdriverServer = template['generic-webdriver-server'];
    const defs = Object.assign(template.defs || {}, nodeConfig.defs || {});
    const capabilities = requiredField(
        template, templatesPath, 'capabilities', `${templateName}.`);
    if (capabilities.browserName == 'safari') {
      hasSafariNode = true;
    }

    // We always start with the "java" command.
    const args = [javaCommand];

    // There may be java definitions to set.
    for (const key in defs) {
      const value = substituteParams(defs[key], params);
      if (value) {
        args.push(`-D${key}=${value}`);
      }
    }

    if (genericWebdriverServer) {
      // Preload GenericWebDriverServer and launch Selenium after.
      args.push('-cp');
      args.push(
          genericWebdriverServerJarPath + classPathSeparator +
          seleniumStandaloneJarPath);
      args.push('org.openqa.grid.selenium.GridLauncherV3');
    } else {
      // Launch Selenium directly.
      args.push('-jar', seleniumStandaloneJarPath);
    }

    // Standard configs for role & timeouts.
    args.push('-role', 'node');
    args.push('-timeout', '30', '-browserTimeout', '1200');
    args.push('-register', 'true', '-registerCycle', '5000');

    // This allows us to connect to Android browsers over adb from any platform.
    // Normally, Selenium wipes your capabilities if they don't match the host
    // OS, causing a bogus registration to the hub.  Since Android is seen as
    // part of the "Linux" family by Selenium, we need this behavior disabled
    // to host Android devices on Windows or Mac nodes.
    args.push('-enablePlatformVerification', 'false');

    // The hub to register to.
    args.push('-hub', hub);

    // If a local IP/hostname is specified, register the node with the hub at
    // that address.  For some systems with multiple interfaces, you may need
    // this config to get nodes properly registered.
    //
    // Don't pass it to Selenium as "-host", which would also bind the node to
    // that address alone.  At startup, Selenium 3 waits for its own port to
    // come up by connecting to localhost, which can't reach a node bound to
    // another address.  It retries for 10 seconds and then carries on, but if
    // an attempt fails with anything other than "connection refused" during
    // that time, the node dies without ever registering.  On macOS, that
    // happens with ENOBUFS ("No buffer space available").  So the node listens
    // on all interfaces, and "-remoteHost" gives the hub this address instead.
    // That needs the port up front, which is why we choose it ourselves.
    if (host) {
      const port = ports[index];
      // An IPv6 literal needs brackets in a URL.
      const urlHost =
          host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
      args.push('-port', String(port));
      args.push('-remoteHost', `http://${urlHost}:${port}`);
    }

    // The capabilities this node will declare to the grid.  May include
    // template parameters.
    const capabilitiesArray = [];
    for (const key in capabilities) {
      const value = substituteParams(capabilities[key], params);
      capabilitiesArray.push(`${key}=${value}`);
    }
    args.push('-capabilities', capabilitiesArray.join(','));

    nodeCommands.push(args);
  }

  // Schedule a daily restart to maintain stability.
  const dailyRestart = config['daily_restart'];

  if (dailyRestart && typeof dailyRestart == 'string') {
    const msUntilRestart = getMsUntilNextOccurrence(dailyRestart);
    console.log(`Scheduling restart in ${msUntilRestart / 1000}s`);
    setTimeout(() => {
      console.log('Restart time reached. Exiting.');
      process.exit(2);
    }, msUntilRestart);
  }

  if (process.platform == 'darwin' && hasSafariNode) {
    killNonAutomationSafari();
  }

  // Launch the node commands.  If any of them fail, shut down the others.
  const processes = [];
  for (const args of nodeCommands) {
    const command = args.shift();

    console.log('Spawning child process:', args);
    const child = child_process.spawn(command, args, spawnOptions);

    child.once('error', (event) => {
      console.log('Child process errored.', event);
      stopAllProcesses(processes);
      process.exit(1);
    });
    child.once('exit', (event) => {
      console.log('Child process exited.', event);
      stopAllProcesses(processes);
      process.exit(1);
    });

    processes.push(child);
  }

  if (process.platform == 'darwin') {
    setInterval(() => {
      reapSupersededSafariDrivers(processes);
      // Something may open Safari while the nodes run, such as a person over
      // VNC, so keep checking, not just at startup.
      if (hasSafariNode) {
        killNonAutomationSafari();
      }
    }, SAFARIDRIVER_REAP_INTERVAL_MS);
  }

  // adb connections drop over time, so keep checking on them.
  if (adbSerials.length) {
    keepAdbDevicesConnected(adbSerials, adbStatuses);
  }

  // If shut down politely, exit with code 0.
  // This is important, as it will not trigger a restart on macOS.
  // Without this, there is no way to shut down a service on macOS explicitly
  // without the keepAlive setting starting it again.
  process.once('SIGTERM', () => {
    console.log('Received SIGTERM.  Quitting.');
    process.exit(0);
  });

  // Add an explicit handler to kill all processes when _this_ process stops.
  // This seems to help with service shut down on Windows, which would
  // otherwise leave the child processes orphaned and running.
  process.once('exit', () => {
    console.log('Exit event.');
    stopAllProcesses(processes);
  });

  // Now the nodejs process will remain open until either all subprocesses stop
  // or until the script itself is killed.  If a subprocess is killed or
  // otherwise dies, the script will respond by shutting down all others.
}

main().catch((error) => {
  // Exit non-zero so that the service manager restarts us and tries again.
  console.error(error);
  process.exit(1);
});
