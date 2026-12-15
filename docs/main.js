/*
 * main.js -- 給「index.html 直接就開跑」用的版本（IDBFS 版）
 *
 * 原始檔: https://sdlpal.github.io/demo/main.js (SDLPAL 專案, GPLv3)
 * 本檔的差異: 只保留「自動載入 + 自動啟動」這條路
 *   * 沒有檔案選擇框、沒有 Launch / Delete Data / Download Saved Games 按鈕
 *   * 不讀任何 URL 參數
 *   * 開頁面 -> mount IDBFS(/data) -> syncfs(讀回上次的資料，含存檔)
 *     -> fetch(DATA_ZIP) -> 解壓到 /data -> syncfs(寫回) -> 呼叫 EMSCRIPTEN_main()
 *
 * 因為 SDLPAL 的 PAL_PREFIX 在 Emscripten 版是 "/data/"（sdlpal/emscripten/
 * pal_config.h），所以只要把 zip 解到 /data 就會被引擎找到。
 * 解壓時路徑一律轉小寫，跟 upstream 的 loadZip() 一致（引擎開檔也會轉小寫）。
 *
 * 為什麼要 IDBFS: /data 被 mount 成 IndexedDB 之後，遊戲寫的檔案(存檔 *.rpg、
 * sdlpal.log)會留在瀏覽器裡，重新整理/關掉再開都還在。引擎自己在 fclose 時
 * 也會 syncfs（sdlpal/emscripten/emscripten_adapter.cpp 的 EMSCRIPTEN_fclose）。
 *
 * ★ syncfs 一律「最多等 SYNC_TIMEOUT_MS」: 正常瀏覽器幾十毫秒就回來，
 *   但如果 IndexedDB 被停用/壞掉/太慢，syncfs 的 callback 可能永遠不來，
 *   那就照樣往下跑（遊戲資料本來就會從 zip 重解，不靠 IDBFS 也活得下去）。
 */

var DATA_ZIP = 'pal-btpw.zip';   // 跟 index.html 同目錄; 換資料只要換這個檔
var SYNC_TIMEOUT_MS = 4000;      // 等 FS.syncfs 的上限，超過就繼續

// 這幾個只是給人看/給無頭瀏覽器測試用的狀態
window.palStatus = { stage: 'init', error: null, files: [], syncTimedOut: false };

var statusElement = document.getElementById('status');
var progressElement = document.getElementById('progress');
var spinnerElement = document.getElementById('spinner');

function setStatus(text) {
    if (statusElement) statusElement.innerHTML = text;
    if (text) console.log('[status] ' + text);
}

function setProgress(frac) {
    if (!progressElement) return;
    progressElement.hidden = false;
    progressElement.value = Math.round(frac * 100);
    progressElement.max = 100;
}

function fail(err) {
    var msg = (err && err.message) ? err.message : String(err);
    window.palStatus.stage = 'error';
    window.palStatus.error = msg;
    spinnerElement.style.display = 'none';
    setStatus('錯誤：' + msg + '（詳見 console）');
    console.error(err);
}

var Module = {
    preRun: [],
    postRun: [],
    print: function (text) { console.log(text); },
    printErr: function (text) { console.error(text); },
    canvas: (function () {
        var canvas = document.getElementById('canvas');
        // WebGL context 掉了就別再繼續（upstream 也是直接 alert）
        canvas.addEventListener('webglcontextlost', function (e) {
            alert('WebGL context lost. You will need to reload the page.');
            e.preventDefault();
        }, false);
        return canvas;
    })(),
    setStatus: function (text) {
        // Emscripten runtime 會用這個回報「下載 xxx (1/3)」之類的進度
        if (!Module.setStatus.last) Module.setStatus.last = { time: Date.now(), text: '' };
        if (text === Module.setStatus.last.text) return;
        var m = text.match(/([^(]+)\((\d+(\.\d+)?)\/(\d+)\)/);
        var now = Date.now();
        if (m && now - Module.setStatus.last.time < 30) return;
        Module.setStatus.last.time = now;
        Module.setStatus.last.text = text;
        if (m) {
            setProgress(parseInt(m[2]) / parseInt(m[4]));
            spinnerElement.style.display = 'inline-block';
            setStatus(m[1]);
        } else {
            if (progressElement) progressElement.hidden = true;
            if (!text) spinnerElement.style.display = 'none';
            if (text) setStatus(text);
        }
    },
    totalDependencies: 0,
    monitorRunDependencies: function (left) {
        this.totalDependencies = Math.max(this.totalDependencies, left);
        Module.setStatus(left
            ? 'Preparing... (' + (this.totalDependencies - left) + '/' + this.totalDependencies + ')'
            : 'All downloads complete.');
    },
    onRuntimeInitialized: function () { boot(); }
};

// ---------------------------------------------------------------- 檔案系統

function mountDataFs() {
    try {
        FS.mkdir('/data');
    } catch (e) {
        // 已經有了
    }
    try {
        FS.mount(IDBFS, {}, '/data');
    } catch (e) {
        // 掛不起來（例如 IDBFS 沒 link 進來）也還能玩，只是存檔不會留
        console.warn('IDBFS mount 失敗，這次的存檔不會保留:', e);
    }
}

// populate=true  = 從 IndexedDB 讀回 /data
// populate=false = 把 /data 寫進 IndexedDB
function syncfs(populate) {
    return new Promise(function (resolve) {
        var done = false;
        var timer = setTimeout(function () {
            if (done) return;
            done = true;
            window.palStatus.syncTimedOut = true;
            console.warn('FS.syncfs(' + !!populate + ') 超過 '
                + SYNC_TIMEOUT_MS + ' ms 沒回來，繼續往下跑');
            resolve();
        }, SYNC_TIMEOUT_MS);
        FS.syncfs(!!populate, function (err) {
            if (done) return;
            done = true;
            clearTimeout(timer);
            if (err) console.warn('FS.syncfs(' + !!populate + ') 失敗:', err);
            resolve();
        });
    });
}

function loadZipFromUrl(url) {
    setStatus('下載 ' + url + ' …');
    return fetch(url, { cache: 'no-cache' })
        .then(function (resp) {
            if (!resp.ok) throw new Error('下載 ' + url + ' 失敗: HTTP ' + resp.status);
            return resp.arrayBuffer();
        })
        .then(function (buf) {
            setStatus('解壓 ' + url + ' (' + Math.round(buf.byteLength / 1024) + ' KB) …');
            return JSZip.loadAsync(buf);
        })
        .then(function (zip) {
            var jobs = [];
            var names = [];
            zip.forEach(function (relativePath, entry) {
                if (relativePath.includes('._')) {
                    console.log('ignoring file ' + relativePath);   // macOS 的垃圾
                    return;
                }
                if (entry.dir) {
                    var parts = relativePath.split('/');
                    var cur = '/data';
                    for (var i = 0; i < parts.length; i++) {
                        if (!parts[i]) continue;
                        cur += '/' + parts[i];
                        try { FS.mkdir(cur.toLowerCase(), 0777); } catch (e) { /* 已存在 */ }
                    }
                } else {
                    var target = '/data/' + relativePath.toLowerCase();
                    names.push(target);
                    jobs.push(entry.async('uint8array').then(function (arr) {
                        FS.writeFile(target, arr, { encoding: 'binary' });
                    }));
                }
            });
            return Promise.all(jobs).then(function () {
                window.palStatus.files = names;
                if (names.indexOf('/data/fbp.mkf') < 0) {
                    throw new Error('zip 裡沒有 fbp.mkf（結構要像 data/ 目錄的內容，'
                        + '不是 data/ 這一層）');
                }
            });
        });
}

// ---------------------------------------------------------------- 啟動流程

function boot() {
    window.palStatus.stage = 'fs';
    mountDataFs();

    setStatus('讀取瀏覽器儲存空間…');
    syncfs(true)                                     // 把上次的存檔讀回來
        .then(function () {
            window.palStatus.stage = 'zip';
            return loadZipFromUrl(DATA_ZIP);
        })
        .then(function () {
            window.palStatus.stage = 'sync';
            setStatus('寫入瀏覽器儲存空間…');
            return syncfs(false);                    // 把 zip 解出來的資料寫進 IndexedDB
        })
        .then(function () {
            window.palStatus.stage = 'run';
            spinnerElement.style.display = 'none';
            setStatus('遊戲執行中…');
            runGame();
        })
        .catch(fail);
}

function runGame() {
    var mainFunc = Module.cwrap('EMSCRIPTEN_main', 'number', ['number', 'number'], { async: true });
    mainFunc(0, 0);
}

setStatus('初始化…');

window.onerror = function (event) {
    setStatus('Exception thrown, see JavaScript console');
    spinnerElement.style.display = 'none';
};
