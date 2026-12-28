'use strict';
// datebomb clock for Node.js. Loaded with --require through NODE_OPTIONS.
//
// Adds a fixed offset to the wall clock of this process, its worker threads,
// its child processes and every vm context it opens (Jest and vitest vmThreads
// run test files in those). Time keeps running from there. Timers,
// performance.now(), process.hrtime() and file times are left alone.

(function datebomb() {
  const env = process.env;
  const offset = Number(env.DATEBOMB_OFFSET_MS);
  if (!Number.isFinite(offset) || !env.DATEBOMB_BEACON) return;
  const MARK = Symbol.for('datebomb.clock');
  if (globalThis[MARK]) return;

  const fs = require('fs');
  const path = require('path');
  const vm = require('vm');
  const cp = require('child_process');
  const { threadId, isMainThread } = require('worker_threads');

  const requireFlag = `--require ${JSON.stringify(__filename.replace(/\\/g, '/'))}`;
  let main = process.argv[1] ? String(process.argv[1]) : '';
  try {
    if (main) main = fs.realpathSync(main); // npm is a link to npm-cli.js
  } catch {}
  main = main.replace(/\\/g, '/');
  // Package managers only start the real thing. They keep the real clock.
  // A project may live in a folder called npm, and Windows keeps global packages
  // in one, so the folder name alone says nothing.
  const launcher =
    isMainThread &&
    (/\/node_modules\/(npm|pnpm|yarn|corepack|cross-env|npm-run-all2?|dotenv-cli)\/(?!.*\/node_modules\/)/.test(main) ||
      /\/(npm-cli|npx-cli|pnpm|pnpx|yarn|yarnpkg|yarn-\d[\w.-]*|corepack)(\.[cm]?js)?$/.test(main));

  keepInChildren();
  if (!launcher) {
    // With libfaketime the offset is 0 here, because libc already moved.
    install(globalThis, offset, MARK);
    if (offset) {
      try {
        const origin = performance.timeOrigin + offset;
        Object.defineProperty(performance, 'timeOrigin', { value: origin, configurable: true, enumerable: true });
      } catch {}
      patchVm();
    }
  }
  require('module').syncBuiltinESMExports();
  beacon();

  function beacon() {
    try {
      const info = { runtime: 'node', version: process.version, pid: process.pid, thread: threadId, launcher, main, now: Date.now() };
      fs.writeFileSync(path.join(env.DATEBOMB_BEACON, `node-${process.pid}-${threadId}.json`), JSON.stringify(info));
    } catch {}
  }

  // A child started with its own `env` would fall back to the real clock and
  // disagree with its parent.
  function keepInChildren() {
    const withFlag = (value) => (value && value.includes(__filename.replace(/\\/g, '/')) ? value : `${value ? value + ' ' : ''}${requireFlag}`);
    const carried = {};
    for (const key of ['DATEBOMB_OFFSET_MS', 'DATEBOMB_BEACON']) carried[key] = env[key];
    if (isMainThread) env.NODE_OPTIONS = withFlag(env.NODE_OPTIONS);

    const spawn = cp.ChildProcess.prototype.spawn;
    cp.ChildProcess.prototype.spawn = function (options) {
      if (options && Array.isArray(options.envPairs)) {
        const pairs = options.envPairs.filter((p) => !/^(NODE_OPTIONS|DATEBOMB_OFFSET_MS|DATEBOMB_BEACON)=/i.test(p));
        const old = options.envPairs.find((p) => /^NODE_OPTIONS=/i.test(p));
        pairs.push(`NODE_OPTIONS=${withFlag(old ? old.slice(13) : '')}`);
        for (const key of Object.keys(carried)) pairs.push(`${key}=${carried[key]}`);
        options.envPairs = pairs;
      }
      return spawn.apply(this, arguments);
    };
    for (const name of ['spawnSync', 'execFileSync', 'execSync']) {
      const original = cp[name];
      cp[name] = function (...args) {
        const options = args.find((a) => a && typeof a === 'object' && !Array.isArray(a));
        if (options && options.env) {
          args[args.indexOf(options)] = {
            ...options,
            env: { ...options.env, ...carried, NODE_OPTIONS: withFlag(options.env.NODE_OPTIONS) },
          };
        }
        return original.apply(this, args);
      };
    }
    // The same goes for a worker thread with its own `env`.
    const threads = require('worker_threads');
    const Worker = threads.Worker;
    threads.Worker = class extends Worker {
      constructor(file, options) {
        const own = options && options.env && typeof options.env === 'object';
        super(file, own ? { ...options, env: { ...options.env, ...carried, NODE_OPTIONS: withFlag(options.env.NODE_OPTIONS) } } : options);
      }
    };
    Object.defineProperty(threads.Worker, 'name', { value: 'Worker', configurable: true });
  }

  function patchVm() {
    const source = `(${install.toString()})(globalThis, ${offset}, Symbol.for('datebomb.clock'))`;
    const script = new vm.Script(source, { filename: 'datebomb-clock.js' });
    const createContext = vm.createContext;
    vm.createContext = function (...args) {
      const context = createContext.apply(this, args);
      try {
        script.runInContext(context);
      } catch {}
      return context;
    };
    const options = (o) => (o && typeof o === 'object' ? { name: o.contextName, origin: o.contextOrigin, codeGeneration: o.contextCodeGeneration, microtaskMode: o.microtaskMode } : undefined);
    const enter = (object, o) => {
      const clean = Object.fromEntries(Object.entries(options(o) || {}).filter(([, v]) => v !== undefined));
      return vm.isContext(object || (object = {})) ? object : vm.createContext(object, clean);
    };
    vm.runInNewContext = function (code, object, o) {
      return vm.runInContext(code, enter(object, o), typeof o === 'string' ? { filename: o } : o);
    };
    vm.Script.prototype.runInNewContext = function (object, o) {
      return this.runInContext(enter(object, o), o);
    };
  }

  // Also runs as source text inside vm contexts: nothing from outside here.
  function install(g, offset, mark) {
    if (g[mark]) return;
    Object.defineProperty(g, mark, { value: true });
    if (!offset) return;
    const Real = g.Date;
    const realNow = Real.now;
    const now = () => realNow() + offset;

    function Clock(...args) {
      if (!new.target) return new Real(now()).toString();
      return Reflect.construct(Real, args.length ? args : [now()], new.target === Clock ? Real : new.target);
    }
    const hidden = (value) => ({ value, writable: true, configurable: true, enumerable: false });
    Object.defineProperties(Clock, {
      name: { value: 'Date', configurable: true },
      length: { value: 7, configurable: true },
      prototype: { value: Real.prototype, writable: false },
      now: hidden({ now() { return now(); } }.now),
      parse: hidden(Real.parse),
      UTC: hidden(Real.UTC),
    });
    Object.defineProperty(Real.prototype, 'constructor', hidden(Clock));
    Object.defineProperty(g, 'Date', hidden(Clock));

    // Without an argument these read the real clock inside the engine.
    const DTF = g.Intl && g.Intl.DateTimeFormat;
    const format = DTF && Object.getOwnPropertyDescriptor(DTF.prototype, 'format');
    if (format && format.get) {
      const bound = new WeakMap();
      Object.defineProperty(DTF.prototype, 'format', {
        ...format,
        get() {
          const real = format.get.call(this);
          if (!bound.has(this)) bound.set(this, (date) => real(date === undefined ? now() : date));
          return bound.get(this);
        },
      });
      const toParts = DTF.prototype.formatToParts;
      Object.defineProperty(DTF.prototype, 'formatToParts', hidden({
        formatToParts(date) { return toParts.call(this, date === undefined ? now() : date); },
      }.formatToParts));
    }

    const T = g.Temporal;
    if (T && T.Now && T.Instant) {
      const zoneId = T.Now.timeZoneId.bind(T.Now);
      const instant = () => T.Instant.fromEpochMilliseconds(now());
      const zoned = (tz) => instant().toZonedDateTimeISO(tz === undefined ? zoneId() : tz);
      const fakes = {
        instant,
        zonedDateTimeISO: zoned,
        plainDateTimeISO: (tz) => zoned(tz).toPlainDateTime(),
        plainDateISO: (tz) => zoned(tz).toPlainDate(),
        plainTimeISO: (tz) => zoned(tz).toPlainTime(),
      };
      for (const key of Object.keys(fakes)) Object.defineProperty(T.Now, key, hidden(fakes[key]));
    }
  }
})();
