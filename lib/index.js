import './utils/global'
import {downloadTextFile} from './utils/exportTxtFile'
import recordClass from './record'
import monitorClass from './monitor'
import dbWorker from './worker.js';

let dbInstrance = null
let messageIdCounter = 0;
const VERSION = process.env.VERSION

// 通信工具函数
function createMessageHandler() {
  const _this = this
  const pendingMessages = new Map();
  
  function sendMessage(worker, type, data) {
    return new Promise((resolve, reject) => {
      const messageId = ++messageIdCounter;
      pendingMessages.set(messageId, { resolve, reject });
      
      try {
        // 尝试直接发送消息
        worker.postMessage({ type, data, messageId });
      } catch (error) {
        // 检查是否是序列化错误
        if (error.message && error.message.includes('could not be cloned')) {
        //   console.warn('检测到无法序列化的对象，尝试进行处理...');
          
          try {
            // 处理无法序列化的数据
            const processedData = processUnserializableData(data);
            // 重新尝试发送处理后的数据
            worker.postMessage({ type, data: processedData, messageId });
          } catch (processingError) {
            reject(new Error('数据无法序列化且处理失败: ' + processingError.message));
          }
        } else {
          // 其他错误直接拒绝
          reject(error);
        }
      }
    });
  }
  
  // 处理无法序列化的对象
  function processUnserializableData(data) {
    // 如果是数组，递归处理每个元素
    if (Array.isArray(data)) {
      return data.map(item => processUnserializableData(item));
    }
    
    // 如果是对象，递归处理每个属性
    if (data && typeof data === 'object') {
      // 处理Error对象
      if (data instanceof Error) {
        return {
          type: 'Error',
          name: data.name,
          message: data.message,
          stack: data.stack,
          description: '该对象无法序列化存储，已转换为错误信息'
        };
      }
      
      // 处理Date对象
      if (data instanceof Date) {
        return {
          type: 'Date',
          value: data.toISOString(),
          description: '日期对象已转换为ISO字符串'
        };
      }
      
      // 处理正则表达式
      if (data instanceof RegExp) {
        return {
          type: 'RegExp',
          pattern: data.source,
          flags: data.flags,
          description: '正则表达式对象已转换为字符串表示'
        };
      }
      
      // 尝试检查是否有循环引用或其他不可序列化的情况
      try {
        // 测试是否可序列化
        data = JSON.stringify(data);
        // 如果通过测试，返回原对象
        return data;
      } catch (e) {
        // 对于其他不可序列化的对象，转换为字符串描述
        const className = data.constructor ? data.constructor.name : 'Object';
        return {
          type: className,
          description: '该对象无法序列化存储',
          stringified: String(data)
        };
      }
    }
    
    // 基本类型直接返回
    return data;
  }
  
  function handleMessage(e) {
    const { type, messageId, result, error } = e.data;
    
    if (type === 'response' && messageId && pendingMessages.has(messageId)) {
      const { resolve } = pendingMessages.get(messageId);
      pendingMessages.delete(messageId);
      resolve(result);
    } else if (type === 'error' && messageId && pendingMessages.has(messageId)) {
      const { reject } = pendingMessages.get(messageId);
      pendingMessages.delete(messageId);
      reject(new Error(error));
    } else if (type === 'socket_connect') {
      // 处理socket连接事件
      console.log('WebSocket连接成功:', e.data);
    } else if (type === 'open_real_log') {
      // 处理开启实时日志事件
       console.log = _this.log.bind(_this);
    } else if (type === 'handle_scirpt') {
      // 在主线程中执行eval
      try {
        const result = eval(e.data.data);
        if (e.data.data.includes('console.log')) { return; }
        _this.log('控制台执行脚本：', result);
      } catch (err) {
        _this.log('控制台执行脚本错误：', '原因：' + err);
      }
    }
  }
  
  return { sendMessage, handleMessage };
}

/*
* expirationTime[number]: 保存日志的天数
* isEmit[bool]: 是否在控制台打印日志
* roomId[string|number]: 连入的房间id， 建议传用户名称
* serveUrl[string]: 服务器地址
* path[string]: nginx配置的二级路径，线上默认‘/logdb’。  本地不需要带
* openRecord[bool]: 是否开启录屏功能
* openMonitor[bool]: 是否开启错误监控功能
*/
export default class loggerDb {
    constructor(props = {}) {
        // 单例模式
        if (dbInstrance) {
            return dbInstrance
        }
        let {
            databaseName = 'log_v2',
            expirationTime = 7,
            isEmit,
            serveUrl = 'https://printcenter.kuaidizs.cn',
            path,
            openRecord = false,
            openMonitor = false,
            roomId = 1,
        } = props;
        if(typeof path !== 'string'){
            path = '/logdb'
        }
        if (typeof databaseName !== 'string') {
            throw 'databaseName must be string';
        }
        
        // 初始化Web Worker
        try{
            this.worker = new dbWorker();
        }catch(err){
            console.error('创建Web Worker失败:', err);
            return;
        }
        const { sendMessage, handleMessage } = createMessageHandler.call(this);
        this.sendMessage = sendMessage.bind(this, this.worker);
        this.worker.onmessage = handleMessage;
        this.version = VERSION;
        this.databaseName = databaseName;
        this.headers = [
            { label: 'ID', props: 'id' },
            { label: '时间戳', props: 'timeStamp' },
            { label: '记录时间', props: 'time' },
            { label: '记录内容', props: 'loggerInfo' },
            { label: '类型', props: 'logType' },
            { label: '录屏数据', props: 'recordEvent' },
            { label: '详情内容', props: 'infoData' }
        ];
        
        this.isEmit = isEmit;
        this.room = roomId
        this.serveUrl = serveUrl
        this.path = path
        
        this.errLoopNum = 0;   // 错误次数，避免死循环
        dbInstrance = this
 
        // 初始化数据库
        this.sendMessage('init_db', {
            databaseName,
            expirationTime,
        }).catch(err => {
            console.error('数据库初始化失败:', err);
        });
        
        document.addEventListener('keydown', (e) => {
            // ctrl+F11 快捷开启在线分析页， url以弹窗形式展示
            if (e.ctrlKey && (e.keyCode === 123 || e.keyCode === 122)) {
                this.openOnline()
                const boxHtml = document.createElement('div')
                boxHtml.setAttribute('style', 'position: fixed;height:30px;line-height:30px;top:0;width:100%;background:#fff;z-index:100000;text-align:center')
                setTimeout(() => {
                    boxHtml.innerHTML = '已启动在线分析页：https://oivoee-admin.site.laf.run/';
                    document.body.appendChild(boxHtml)
                }, 500)
                setTimeout(() => {
                    boxHtml.remove()
                }, 8000)
                
                return
            }
        })
        
        // 录屏
        this.record = new recordClass({ logDb: this, openRecord })
        if(openMonitor){
            this.monitor = new monitorClass({ db: this })
        }
        
        if(document.cookie.includes('isOpenOnline=true')){
            this.connectOnline()
        }else{
            this.checkOpenOnline().then((isOpenOnline)=>{
                if(isOpenOnline){
                    this.openOnline()
                }
            })
        }
    }
    
    /* 清除指定时长外的日志 */
    async updateDatabase() {
        return this.sendMessage('update_database');
    }

    /* 启动在线可视化页 */
    openOnline() {
        this.connectOnline()
        // 保持链接24小时。
        const expires = new Date(Date.now() + 86400000).toUTCString();
        document.cookie = `isOpenOnline=true; expires=${expires}; path=/`;
    }

    connectOnline(serveUrl){
        serveUrl = serveUrl || this.serveUrl;
        let zId = localStorage.getItem('zId')
        if(!zId){
            // 获取月日时分秒
            zId = `${new Date().getMonth() + 1}${new Date().getDate()}.${new Date().getHours()}.${new Date().getMinutes()}.${new Date().getSeconds()}`
            localStorage.setItem('zId', zId)
        }
        return this.sendMessage('connect_socket', {
            room: this.room,
            serveUrl,
            zId,
            version: this.version,
        });
    }

    /*获取时间段内的所有数据
    * 参数说明： 
    * 不传则获取所有数据
    * 参数1： start 【日期字符串|日期对象|时间戳】开始时间，不传则从最初始开始查
    * 参数2：  end  【日期字符串|日期对象|时间戳】结束时间，不传则截止到最后一条
    */
    async get(start, end) {
        try {
            const result = await this.sendMessage('get', [start, end]);
            if (result.success) {
                const itemList = result.data || [];
                let logText = JSON.stringify(itemList);
                downloadTextFile(logText, `log.txt`);
                return itemList;
            } else {
                console.error('获取数据失败:', result.message);
                return [];
            }
        } catch (error) {
            console.error('获取数据异常:', error);
            return [];
        }
    }

    // 获取日期为维度的所有数据，适用于数据量少的场合
    async getDate(dateString) {
        try {
            const result = await this.sendMessage('get_date', dateString);
            if (result.success) {
                const data = result.data;
                if (typeof dateString === 'string' && data) {
                    console.info(data);
                    downloadTextFile(data, `${dateString}.txt`);
                } else if (data) {
                    console.info(data);
                }
                return data;
            } else {
                console.error('获取数据失败:', result.message);
                return {};
            }
        } catch (error) {
            console.error('获取数据异常:', error);
            return {};
        }
    }

    // 日志上传，暂时没用
    async upload() {
        const url = 'http://172.16.30.231:7002/logAnalysis/get'
        try {
            const data = await fetch(url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    name: 'CaiCai',
                    age: '26',
                })
            })
                .then(response => response.json())
            if (data.result == 100) {
                console.info('上传成功')
            }
        } catch(err) {
            console.info('上传请求失败')
        }
    }

    // 添加日志
    async log(...data) {
        // 避免下面的try中一直存在错误，导致死循环
        if (data[0] === 'logdb内报错' && data[1] >= 2) {
            this.errLoopNum = 0;
            return false;
        }
        
        let addedId = null;
        try {
            if (this.isEmit) {
                if (!data.length) {
                    console.info('db.log传入为空');
                } else {
                    console.info.apply(null, data);
                }
            }

            const result = await this.sendMessage('log', data);
            if (result.success) {
                addedId = result.data;
            } else {
                throw new Error(result.message);
            }
            
            if (data[0] === 'logdb内报错') {
                this.errLoopNum = 0;
            }
        } catch (err) {
            this.errLoopNum += 1;
            if (typeof err === 'object' && err.message) {
                this.log('logdb内报错', this.errLoopNum, err.message);
            } else {
                this.log('logdb内报错', this.errLoopNum, err);
            }
        }
        
        const result = {
            onceSpark: async (t) => {
                if(!addedId){return false}
                const recordEvent = await this.record.onceSpark(t);
                return this.updateById(addedId, { recordEvent });
            }
        };
        
        return result;
    }

    async updateById(id, item) {
        try {
            const result = await this.sendMessage('update_by_id', [id, item]);
            return result.success;
        } catch (err) {
            console.error('logDB内错误【更新失败】:', err);
            return false;
        }
    }

    // 创建分支ID（月日时分秒格式）
    createBrachId() {
        const now = new Date();
        const month = (now.getMonth() + 1).toString().padStart(2, '0');
        const day = now.getDate().toString().padStart(2, '0');
        const hours = now.getHours().toString().padStart(2, '0');
        const minutes = now.getMinutes().toString().padStart(2, '0');
        const seconds = now.getSeconds().toString().padStart(2, '0');
        this.branchId = `${month}${day}${hours}${minutes}${seconds}`;
    }

    // 删除当前分支ID
    deleteBrachId() {
        this.branchId = null;
    }

    async checkOpenOnline(){
        let isOpenOnline = false;
        try {
            const response = await fetch(this.serveUrl + this.path + `/user/whiteUser/checkOpenOnline?name=${this.room}`);
            const data = await response.json();
            isOpenOnline = data.data;
        } catch(err) {
            return false;
        }
        return isOpenOnline;
    }

    errorRegister({info}){
        const {typeTxt,errorType,suorcemap,filename} = info;
        let logInfo = '',recordEvent = '';
        if(suorcemap){
            recordEvent = this.record.sparkFun();
        }
        switch(errorType){
            case 'resourceError':
                logInfo = filename;
                break;
            default:
                logInfo = '';
                break;
        }
        this.log(typeTxt, {recordEvent,infoData:info}, logInfo);
    }
}

window.loggerDb = loggerDb;