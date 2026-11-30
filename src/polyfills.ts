/* Early browser polyfills for older iOS Safari (13–16) & restricted in-app WebViews */

(function applyEarlyPolyfills() {
  var g: Record<string, any> =
    typeof globalThis !== 'undefined'
      ? (globalThis as Record<string, any>)
      : typeof window !== 'undefined'
      ? (window as unknown as Record<string, any>)
      : typeof self !== 'undefined'
      ? (self as unknown as Record<string, any>)
      : {};

  try {
    if (typeof g.globalThis === 'undefined') {
      g.globalThis = g;
    }
  } catch {
    // ignore read-only globalThis
  }

  // 1. queueMicrotask fallback (Safari < 12.1)
  if (typeof g.queueMicrotask !== 'function') {
    g.queueMicrotask = function (cb: () => void) {
      Promise.resolve()
        .then(cb)
        .catch(function (err) {
          setTimeout(function () {
            throw err;
          }, 0);
        });
    };
  }

  // 2. Object.hasOwn fallback (Safari < 15.4)
  if (typeof Object.hasOwn !== 'function') {
    Object.defineProperty(Object, 'hasOwn', {
      value: function hasOwn(obj: object, prop: PropertyKey): boolean {
        if (obj === null || obj === undefined) {
          throw new TypeError('Cannot convert undefined or null to object');
        }
        return Object.prototype.hasOwnProperty.call(Object(obj), prop);
      },
      configurable: true,
      writable: true,
    });
  }

  // 3. Array.prototype.at, String.prototype.at, TypedArray.prototype.at (Safari < 15.4)
  function createAtMethod() {
    return function at(this: { length: number; [index: number]: unknown }, n: number) {
      var len = this.length >>> 0;
      var relativeIndex = Math.trunc(Number(n)) || 0;
      var k = relativeIndex >= 0 ? relativeIndex : len + relativeIndex;
      if (k < 0 || k >= len) return undefined;
      return this[k];
    };
  }

  if (typeof Array.prototype.at !== 'function') {
    Object.defineProperty(Array.prototype, 'at', {
      value: createAtMethod(),
      configurable: true,
      writable: true,
    });
  }

  if (typeof String.prototype.at !== 'function') {
    Object.defineProperty(String.prototype, 'at', {
      value: function at(this: string, n: number) {
        var str = String(this);
        var len = str.length;
        var relativeIndex = Math.trunc(Number(n)) || 0;
        var k = relativeIndex >= 0 ? relativeIndex : len + relativeIndex;
        if (k < 0 || k >= len) return undefined;
        return str.charAt(k);
      },
      configurable: true,
      writable: true,
    });
  }

  var typedArrayProtos = [
    typeof Int8Array !== 'undefined' ? Int8Array.prototype : null,
    typeof Uint8Array !== 'undefined' ? Uint8Array.prototype : null,
    typeof Uint8ClampedArray !== 'undefined' ? Uint8ClampedArray.prototype : null,
    typeof Int16Array !== 'undefined' ? Int16Array.prototype : null,
    typeof Uint16Array !== 'undefined' ? Uint16Array.prototype : null,
    typeof Int32Array !== 'undefined' ? Int32Array.prototype : null,
    typeof Uint32Array !== 'undefined' ? Uint32Array.prototype : null,
    typeof Float32Array !== 'undefined' ? Float32Array.prototype : null,
    typeof Float64Array !== 'undefined' ? Float64Array.prototype : null,
  ];
  for (var tIdx = 0; tIdx < typedArrayProtos.length; tIdx += 1) {
    var proto = typedArrayProtos[tIdx];
    if (proto && typeof proto.at !== 'function') {
      try {
        Object.defineProperty(proto, 'at', {
          value: createAtMethod(),
          configurable: true,
          writable: true,
        });
      } catch {
        // ignore immutable prototype
      }
    }
  }

  // 4. String.prototype.replaceAll (Safari < 13.1)
  if (typeof String.prototype.replaceAll !== 'function') {
    Object.defineProperty(String.prototype, 'replaceAll', {
      value: function replaceAll(
        this: string,
        search: string | RegExp,
        replacement: string | ((substring: string, ...args: any[]) => string)
      ) {
        var str = String(this);
        if (search instanceof RegExp) {
          if (!search.global) {
            throw new TypeError('String.prototype.replaceAll called with a non-global RegExp argument');
          }
          return str.replace(search, replacement as any);
        }
        var searchStr = String(search);
        if (searchStr === '') {
          return str.split('').join(String(replacement));
        }
        if (typeof replacement === 'function') {
          var parts = str.split(searchStr);
          var out = parts[0];
          var offset = parts[0].length;
          for (var i = 1; i < parts.length; i += 1) {
            out += String(replacement(searchStr, offset, str)) + parts[i];
            offset += searchStr.length + parts[i].length;
          }
          return out;
        }
        return str.split(searchStr).join(String(replacement));
      },
      configurable: true,
      writable: true,
    });
  }

  // 5. Promise.withResolvers (Safari < 17.4, used by PDF.js)
  if (typeof Promise.withResolvers !== 'function') {
    Object.defineProperty(Promise, 'withResolvers', {
      value: function withResolvers<T>() {
        var resolve!: (value: T | PromiseLike<T>) => void;
        var reject!: (reason?: unknown) => void;
        var promise = new Promise<T>(function (res, rej) {
          resolve = res;
          reject = rej;
        });
        return { promise: promise, resolve: resolve, reject: reject };
      },
      configurable: true,
      writable: true,
    });
  }

  // 6. crypto.randomUUID fallback (Safari < 15.4 or non-secure HTTP WebViews)
  try {
    var randomUuidFallback = function (): string {
      var bytes = new Uint8Array(16);
      if (g.crypto && typeof g.crypto.getRandomValues === 'function') {
        g.crypto.getRandomValues(bytes);
      } else {
        for (var i = 0; i < 16; i += 1) {
          bytes[i] = Math.floor(Math.random() * 256);
        }
      }
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      var hex = '';
      for (var j = 0; j < bytes.length; j += 1) {
        var h = bytes[j].toString(16);
        hex += h.length === 1 ? '0' + h : h;
      }
      return (
        hex.slice(0, 8) +
        '-' +
        hex.slice(8, 12) +
        '-' +
        hex.slice(12, 16) +
        '-' +
        hex.slice(16, 20) +
        '-' +
        hex.slice(20, 32)
      );
    };

    if (!g.crypto) {
      try {
        Object.defineProperty(g, 'crypto', {
          value: { randomUUID: randomUuidFallback },
          configurable: true,
        });
      } catch {
        // ignore if crypto cannot be defined
      }
    } else if (typeof g.crypto.randomUUID !== 'function') {
      try {
        Object.defineProperty(g.crypto, 'randomUUID', {
          value: randomUuidFallback,
          configurable: true,
          writable: true,
        });
      } catch {
        try {
          g.crypto.randomUUID = randomUuidFallback;
        } catch {
          // ignore read-only Crypto prototype on locked-down WebViews
        }
      }
    }
  } catch {
    // ignore crypto errors
  }

  // 7. structuredClone fallback (Safari < 15.4)
  if (typeof g.structuredClone !== 'function') {
    var cloneValue = function (value: any, seen: WeakMap<object, any>): any {
      if (value === null || typeof value !== 'object') {
        return value;
      }
      if (seen.has(value)) {
        return seen.get(value);
      }
      if (value instanceof Date) {
        return new Date(value.getTime());
      }
      if (value instanceof RegExp) {
        return new RegExp(value.source, value.flags);
      }
      if (typeof ArrayBuffer !== 'undefined' && value instanceof ArrayBuffer) {
        return value.slice(0);
      }
      if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(value)) {
        var ViewCtor = (value as any).constructor;
        return new ViewCtor(
          value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)
        );
      }
      if (value instanceof Map) {
        var mapCopy = new Map();
        seen.set(value, mapCopy);
        value.forEach(function (v, k) {
          mapCopy.set(cloneValue(k, seen), cloneValue(v, seen));
        });
        return mapCopy;
      }
      if (value instanceof Set) {
        var setCopy = new Set();
        seen.set(value, setCopy);
        value.forEach(function (v) {
          setCopy.add(cloneValue(v, seen));
        });
        return setCopy;
      }
      if (Array.isArray(value)) {
        var arrCopy: any[] = new Array(value.length);
        seen.set(value, arrCopy);
        for (var idx = 0; idx < value.length; idx += 1) {
          if (idx in value) {
            arrCopy[idx] = cloneValue(value[idx], seen);
          }
        }
        return arrCopy;
      }
      var objCopy: Record<string, any> = {};
      seen.set(value, objCopy);
      var keys = Object.keys(value);
      for (var kIdx = 0; kIdx < keys.length; kIdx += 1) {
        var key = keys[kIdx];
        objCopy[key] = cloneValue(value[key], seen);
      }
      return objCopy;
    };

    g.structuredClone = function structuredClone<T>(value: T): T {
      return cloneValue(value, new WeakMap());
    };
  }
})();
