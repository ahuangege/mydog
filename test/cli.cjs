// 先编译框架，再运行 node --test test/cli.cjs
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

function setup(t) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "mydog-cmd-"));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    fs.mkdirSync(path.join(cwd, "config/sys"), { recursive: true });
    const run = (source, ...languages) => {
        fs.writeFileSync(path.join(cwd, "config/sys/route.ts"), source);
        return spawnSync(process.execPath, [require.resolve("../lib/cli.js"), "cmd", ...languages], { cwd, encoding: "utf8" });
    };
    return { cwd, run, cmd: path.join(cwd, "config/cmd.ts") };
}

test("mydog cmd 按路由下标编号，单双引号混用时服务端和客户端顺序、注释一致", (t) => {
    const { cwd, run, cmd } = setup(t);
    fs.writeFileSync(
        path.join(cwd, "mydog_cli.js"),
        'exports.mydog_cmd = (languages, routes) => require("node:fs").writeFileSync("client.json", JSON.stringify({ languages, routes }));',
    );
    const result = run(
        `export default [
            'gate.main.login', // 登录
            // "disabled.main.skip",
            "game.main.read", // 读取
            "onNotice" // 推送
        ];`,
        "ts",
        "cs",
        "ts",
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /build cmd ok/);
    const output = fs.readFileSync(cmd, "utf8");
    assert.match(output, /登录[\s\S]*gate_main_login = 0,/);
    assert.match(output, /game_main_read = 1,/);
    assert.match(output, /onNotice = 2,/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cwd, "client.json"), "utf8")), {
        languages: ["ts", "cs"],
        routes: [
            { cmd: "gate.main.login", note: "登录" },
            { cmd: "game.main.read", note: "读取" },
            { cmd: "onNotice", note: "推送" },
        ],
    });
});

test("mydog cmd 支持单行数组、块注释、尾逗号和无插值的模板字符串", (t) => {
    const { run, cmd } = setup(t);
    const result = run("/* routes */ export default ['a', /* 'skip', */ `b`, \"c\",] as const;");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(cmd, "utf8"), "export const enum cmd {\n\ta = 0,\n\tb = 1,\n\tc = 2,\n}");
});

test("mydog cmd 遇到无法解析的路由时报告行号，不覆盖原文件或调用客户端生成器", (t) => {
    const { cwd, run, cmd } = setup(t);
    fs.writeFileSync(cmd, "original");
    fs.writeFileSync(path.join(cwd, "mydog_cli.js"), 'require("node:fs").writeFileSync("client.txt", "called");');
    for (const source of [
        "export default [\n'a',\n...more, 'b'];",
        "export default [\n'a',\n'b\"];",
        "export default [\n'a',\n`b${name}`];",
        "export default [\n'a',\n'b'",
        "export default [\n'a',\n, 'b'];",
        "export default [\n'a',\n'b' 'c'];",
        "export default [\n'a',\n'b'].concat(more);",
    ]) {
        const result = run(source);
        assert.equal(result.status, 1, source);
        assert.match(result.stderr, /route\.ts:3/);
        assert.doesNotMatch(result.stdout, /build cmd ok/);
        assert.equal(fs.readFileSync(cmd, "utf8"), "original");
        assert.equal(fs.existsSync(path.join(cwd, "client.txt")), false);
    }
});
