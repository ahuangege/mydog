/**
 * After the non-master server is started, it connects to the master server, knows each other, and processes related logic
 */

import Application from "../application";
import { MonitorCli } from "./cliUtil";
import { TcpClient } from "./tcpClient";
import * as define from "../util/define";
import { SocketProxy, loggerLevel, monitor_reg_master, monitor_syncAllServers, monitor_updateServers } from "../util/interfaceDefine";
import { encodeInnerData } from "./msgCoder";
import * as path from "path";
import { randBetweenInt } from "../util/starter";
import { ServerInfo } from "../mydog";

let meFilename = `[${path.basename(__filename, ".js")}.ts]`;

const maxReconnectDelay = 30 * 1000;
const syncDelay = maxReconnectDelay + 5000; // 等其他节点重连并完成注册

export function start(_app: Application) {
    const recognizeToken = _app.someconfig.recognizeToken || {};
    const useMonitor = recognizeToken.useMonitor ?? true;
    if (useMonitor) {
        new monitor_client_proxy(_app);
    }
}

export class monitor_client_proxy {
    private app: Application;
    private socket: SocketProxy = null as any;
    private monitorCli: MonitorCli;
    private heartbeatTimer: NodeJS.Timeout = null as any;
    private heartbeatTimeoutTimer: NodeJS.Timeout = null as any;
    private reconnectCnt = 0;
    private isDie = false;
    private connectTimeoutTimer: NodeJS.Timeout = null;

    private isFirstSyncAll = true;
    private serverIds = new Set<string>(); // 从 Master 同步到本地的节点
    private pendingRemovals = new Set<string>(); // 重连后暂时缺失的节点
    private delaySyncTimer: NodeJS.Timeout = null;

    constructor(app: Application) {
        this.app = app;
        this.monitorCli = new MonitorCli(app);

        const rand = randBetweenInt(200, 2000);
        this.doConnect(rand);
    }

    /**
     * Connect master
     */
    private doConnect(delay: number) {
        if (this.isDie) {
            return;
        }
        this.connectTimeoutTimer = setTimeout(() => {
            if (this.isDie) {
                return;
            }

            const connectCb = () => {
                this.app.logger(loggerLevel.debug, `${meFilename} connected to master success`);

                // Register with the master
                this.register();

                // Heartbeat package
                this.heartbeat();
            };
            this.app.logger(loggerLevel.debug, `${meFilename} try to connect to master now`);
            this.socket = new TcpClient(this.app.masterConfig.port, this.app.masterConfig.host, define.some_config.SocketBufferMaxLen, false, connectCb);
            this.socket.on("data", this.onData.bind(this));
            this.socket.on("close", this.onClose.bind(this));
        }, delay);
    }

    /**
     * register
     */
    private register() {
        let tokenConfig = this.app.someconfig.recognizeToken || {};
        let serverToken = tokenConfig.serverToken || define.some_config.Server_Token;

        let loginInfo: monitor_reg_master = {
            T: define.Monitor_To_Master.register,
            serverInfo: this.app.serverInfo,
            serverToken: serverToken,
        };
        this.send(loginInfo);
    }

    /**
     * Received the msg
     */
    private onData(_data: Buffer) {
        try {
            let data: any = JSON.parse(_data.toString());

            if (data.T === define.Master_To_Monitor.syncAllServers) {
                this.syncAllServers(data as monitor_syncAllServers);
            } else if (data.T === define.Master_To_Monitor.updateServers) {
                this.updateServers(data as monitor_updateServers);
            } else if (data.T === define.Master_To_Monitor.cliMsg) {
                this.monitorCli.deal_master_msg(this, data);
            } else if (data.T === define.Master_To_Monitor.heartbeatResponse) {
                clearTimeout(this.heartbeatTimeoutTimer);
                this.heartbeatTimeoutTimer = null as any;
            }
        } catch (e: any) {
            this.app.logger(loggerLevel.error, e);
        }
    }

    /**
     * closed
     */
    private onClose() {
        this.app.logger(loggerLevel.error, `${meFilename} socket closed, try to reconnect master later`);
        clearTimeout(this.heartbeatTimer);
        clearTimeout(this.heartbeatTimeoutTimer);
        this.heartbeatTimeoutTimer = null as any;
        clearTimeout(this.delaySyncTimer);
        this.delaySyncTimer = null;
        this.pendingRemovals.clear();
        clearTimeout(this.connectTimeoutTimer);

        let delayMs = define.some_config.Time.Monitor_Reconnect_Time * 1000 * Math.pow(2, this.reconnectCnt); // 指数退避
        const rand = 0.7 + Math.random() * 0.4;
        delayMs = Math.floor(delayMs * rand); // 随机抖动
        delayMs = Math.min(delayMs, maxReconnectDelay);

        this.reconnectCnt++;
        this.doConnect(delayMs);
    }

    /**
     * Send heartbeat
     */
    private heartbeat() {
        let timeDelay = define.some_config.Time.Monitor_Heart_Beat_Time * 1000 - 5000 + Math.floor(5000 * Math.random());
        this.heartbeatTimer = setTimeout(() => {
            let heartbeatMsg = { T: define.Monitor_To_Master.heartbeat };
            this.send(heartbeatMsg);
            this.heartbeatTimeout();
            this.heartbeat(); // 重新随机抖动发送心跳
        }, timeDelay);
    }

    /**
     * Heartbeat timeout
     */
    private heartbeatTimeout() {
        if (this.heartbeatTimeoutTimer !== null) {
            return;
        }
        let self = this;
        this.heartbeatTimeoutTimer = setTimeout(function () {
            self.app.logger(loggerLevel.error, `${meFilename} heartbeat timeout, close the socket`);
            self.socket.close();
        }, define.some_config.Time.Monitor_Heart_Beat_Timeout_Time * 1000);
    }

    /**
     * Send message (not buffer)
     */
    send(msg: any) {
        this.socket.send(encodeInnerData(msg));
    }

    private addServers(servers: ServerInfo[]) {
        for (const one of servers) {
            this.pendingRemovals.delete(one.id);
            this.serverIds.add(one.id);
            this.app.addServer(one);
        }
    }

    syncAllServers(data: monitor_syncAllServers) {
        this.reconnectCnt = 0;
        if (this.isFirstSyncAll) {
            this.isFirstSyncAll = false;
        } else {
            // 每次重连都从收到全量列表起等 35 秒，只延迟删除。
            clearTimeout(this.delaySyncTimer);
            this.pendingRemovals = new Set(this.serverIds);
            this.delaySyncTimer = setTimeout(() => this.checkSyncServers(), syncDelay);
        }
        this.addServers(data.all);
    }

    updateServers(data: monitor_updateServers) {
        this.addServers(data.update);
        for (const sid of data.del) {
            if (this.delaySyncTimer) {
                this.pendingRemovals.add(sid);
            } else {
                this.serverIds.delete(sid);
                this.app.removeServer(sid);
            }
        }
    }

    /** 只移除等待结束时仍未注册的节点。 */
    checkSyncServers() {
        clearTimeout(this.delaySyncTimer);
        this.delaySyncTimer = null;
        for (const sid of this.pendingRemovals) {
            this.serverIds.delete(sid);
            this.app.removeServer(sid);
        }
        this.pendingRemovals.clear();
    }
}
