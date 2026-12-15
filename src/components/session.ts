/**
 * session class. The front-end server represents the client connection, and the back-end server is a copy of some data
 */

import { randomBytes } from "crypto";
import { I_clientSocket } from "../mydog";
import Application from "../application";

let app: Application;

// 每个前端进程从随机位置开始递增，降低重启后复用旧连接编号的概率。
let lastSessionId = randomBytes(4).readUInt32BE(0);
function nextSessionId() {
    if (lastSessionId === 0xffffffff) {
        lastSessionId = 0;
    }
    return ++lastSessionId;
}

export function initSessionApp(_app: Application) {
    app = _app;
}

export class Session {
    uid: number = 0; // The bound uid, the unique identifier of the player
    readonly sid: string; // Front-end server id
    readonly sessionId: number; // 同一前端服上的连接编号，重连时重新分配
    version = 1;

    private settings: { [key: string]: any } = {}; // user set,get
    private settingsLocal: { [key: string]: any } = {}; // user set,get（Local, will not sync to backend）

    socket: I_clientSocket = null as any; // Player's socket connection

    expireTime: number = 0; // 过期时间戳

    constructor(sid: string = "", sessionId: number = nextSessionId()) {
        this.sid = sid;
        this.sessionId = sessionId;
    }

    /**
     * Binding session [Note: Front-end call]
     */
    bind(_uid: number): boolean {
        if (!_uid || this.uid) {
            return false;
        }
        if (!app.frontend || !this.socket) {
            return false;
        }
        if (app.clients[_uid]) {
            return false;
        }
        app.clients[_uid] = this.socket;
        this.uid = _uid;
        return true;
    }

    set(_settings: { [key: string]: any }) {
        for (let f in _settings) {
            this.settings[f] = _settings[f];
        }
        this.addVersion();
    }

    get(key: string | number) {
        return this.settings[key];
    }

    delete(keys: (string | number)[]) {
        for (let one of keys) {
            delete this.settings[one];
        }
        this.addVersion();
    }

    setLocal(key: number | string, value: any) {
        this.settingsLocal[key] = value;
    }

    getLocal(key: number | string) {
        return this.settingsLocal[key];
    }

    deleteLocal(key: number | string) {
        delete this.settingsLocal[key];
    }

    /**
     * Close the connection [Note: Front-end call]
     */
    close() {
        if (app.frontend && this.socket) {
            this.socket.close();
        }
    }

    /**
     * Get ip
     */
    getIp() {
        if (this.socket) {
            return this.socket.remoteAddress;
        } else {
            return "";
        }
    }

    /** Send msg to client */
    send(cmd: number, msg: any) {
        if (!app.frontend || !this.socket) {
            return;
        }
        if (msg === undefined) {
            msg = null;
        }
        let buf = app.protoEncode(cmd, msg);
        this.socket.send(buf.head, buf.msg);
    }

    addVersion() {
        if (!app.frontend) {
            return;
        }
        this.version++;
        if (this.version > 4000000000) {
            this.version = 1;
        }
    }

    getSettings() {
        return { sessionId: this.sessionId, version: this.version, settings: this.settings };
    }

    syncSettings(info: { version: number; settings: { [key: string]: any } }) {
        if (!info) {
            return;
        }
        this.version = info.version;
        this.settings = info.settings;
    }
}
