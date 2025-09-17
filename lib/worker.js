import Dexie from 'dexie';
import io from 'socket.io-client';
import pako from 'pako';
import './utils/global.js';

// 初始化数据库
let db = null;
let socket = null;
let serveInstrance = null;

// 数据库操作处理
const dbOperations = {
  init: async (props) => {
    const {
      databaseName = 'log',
      expirationTime = 7,
      roomId = 1,
    } = props;
    
    db = new Dexie(databaseName);
    db.version(4).stores({
      logger: '++id, timeStamp,time',
    });
    
    db.logger = db.table('logger');
    db.room = roomId;
    db.expirationTime = expirationTime * 24 * 3600 * 1000;
    
    // 清除过期日志
    await dbOperations.updateDatabase();
    
    return { success: true, message: '数据库初始化成功' };
  },
  
  updateDatabase: async () => {
    if (!db) return { success: false, message: '数据库未初始化' };
    
    try {
      const filterDate = new Date(Date.now() - db.expirationTime).getTime();
      await db.logger.where('timeStamp').below(filterDate).delete();
      return { success: true, message: '数据库更新成功' };
    } catch (error) {
      return { success: false, message: error.message };
    }
  },
  
  log: async (data) => {
    if (!db) return { success: false, message: '数据库未初始化' };
    
    try {
      let recordEvent = '';
      let infoData = '';
      
      if (data[1] && typeof data[1] === 'object' && (data[1].recordEvent || data[1].infoData)) {
        recordEvent = data[1].recordEvent || '';
        infoData = data[1].infoData || '';
        data[1] = '';
      }
      
      const timeStamp = Date.now();
      let logType = 'log';
      
      if (data.length > 1 && typeof data[0] === 'string' && data[0].length < 100) {
        logType = data[0];
        data.splice(0, 1);
      }
      
      data.push('');
      const loggerInfo = data.reduce((str = '', log) => {
        return str = (typeof str === 'string' ? str : JSON.stringify(str)) + ' ' + (typeof log === 'string' ? log : JSON.stringify(log));
      });
      
      const addedId = await db.logger.add({
        timeStamp,
        time: new Date(timeStamp).format('yyyy-MM-dd hh:mm:ss'),
        logType,
        loggerInfo,
        recordEvent,
        infoData
      });
      
      // 如果开启了实时日志，发送到服务器
      if (serveInstrance && serveInstrance.isOpenRealLog) {
        socketOperations.sendOnceLog({
          timeStamp,
          time: new Date(timeStamp).format('yyyy-MM-dd hh:mm:ss'),
          loggerInfo
        });
      }
      
      return { success: true, data: addedId };
    } catch (error) {
      return { success: false, message: error.message };
    }
  },
  
  get: async (start, end) => {
    if (!db) return { success: false, message: '数据库未初始化' };
    
    try {
      let itemList;
      
      if (!start && !end) {
        itemList = await db.logger.toArray() || [];
      } else {
        let startTime, endTime;
        startTime = new Date(start).getTime() || undefined;
        
        if (end) {
          endTime = new Date(end).getTime() + 999 || undefined;
        } else {
          endTime = new Date().getTime() + 999 || undefined;
        }
        
        const query = db.logger.where('timeStamp');
        if (startTime && endTime) {
          itemList = await query.between(startTime, endTime).toArray() || [];
        } else if (startTime) {
          itemList = await query.aboveOrEqual(startTime).toArray() || [];
        } else if (endTime) {
          itemList = await query.belowOrEqual(endTime).toArray() || [];
        } else {
          itemList = await query.toArray() || [];
        }
      }
      
      return { success: true, data: itemList };
    } catch (error) {
      return { success: false, message: error.message };
    }
  },
  
  getDate: async (dateString) => {
    if (!db) return { success: false, message: '数据库未初始化' };
    
    try {
      let itemList;
      
      if (typeof dateString === 'string') {
        const start = new Date(dateString + ' 00:00:00').getTime() || undefined;
        const end = new Date(dateString + ' 23:59:59').getTime() + 999 || undefined;
        
        itemList = await db.logger
          .where('timeStamp')
          .between(start, end)
          .toArray() || [];
      } else {
        itemList = await db.logger.toArray() || [];
      }
      
      const dateMap = {};
      itemList.forEach(item => {
        const date = item.time.split(' ')[0];
        if (!dateMap[date]) { dateMap[date] = []; }
        dateMap[date].push(item);
      });
      
      const resultData = {};
      Object.keys(dateMap).forEach(key => {
        resultData[key] = JSON.stringify(dateMap[key]);
      });
      
      if (typeof dateString === 'string') {
        return { success: true, data: resultData[dateString] || '' };
      } else {
        return { success: true, data: resultData };
      }
    } catch (error) {
      return { success: false, message: error.message };
    }
  },
  
  updateById: async (id, item) => {
    if (!db) return { success: false, message: '数据库未初始化' };
    
    try {
      await db.logger.update(id, item);
      return { success: true, message: '更新成功' };
    } catch (error) {
      return { success: false, message: error.message };
    }
  },
};

// WebSocket操作处理
const socketOperations = {
  connect: (props) => {
    const {
      room = 1,
      serveUrl,
    } = props;
    
    if (serveInstrance) {
      return { success: true, point: serveInstrance.point };
    }
    
    serveInstrance = {
      db,
      room,
      serveUrl: serveUrl + '/user',
      point: 'socket.io未连上，请等几秒重试',
      isOpenRealLog: false,
    };
    
    const socket = io(serveInstrance.serveUrl, {
      path: '/logdb/socket.io',
      query: { roomId: serveInstrance.room, type: 'user' },
      transports: ['websocket'],
    });
    
    socket.on('connect', () => {
      socket.on('pageUrl', ({ data }) => {
        serveInstrance.point = '已启动在线分析页：' + data;
        self.postMessage({
          type: 'socket_connect',
          data: { point: serveInstrance.point }
        });
      });
      
      socket.on('query', ({ data }) => {
        socketOperations.queryData(data);
      });
      
      socket.on('openRealLog', ({ data }) => {
        serveInstrance.isOpenRealLog = data || true;
        self.postMessage({
          type: 'open_real_log',
          data: true
        });
      });
      
      socket.on('handleScirpt', ({ data }) => {
        // 不再在worker中执行eval，而是将数据发送到主线程
        self.postMessage({
          type: 'handle_scirpt',
          data: data
        });
      });
    });
    
    socket.emit = (function() {
      const originalEmit = socket.emit.bind(socket);
      return (type, data) => {
        originalEmit(type, {
          data,
          roomId: serveInstrance.room,
        });
      };
    })();
    
    serveInstrance.socket = socket;
    
    return { success: true, message: 'WebSocket连接中...' };
  },
  
  sendOnceLog: (log) => {
    if (serveInstrance && serveInstrance.socket) {
      serveInstrance.socket.emit('sendonCeLog', log);
    }
  },
  
  queryData: async (data = {}) => {
    if (!db || !serveInstrance) return;
    
    const {
      start,
      end,
      pageIndex = 1,
      pageSize = 100,
      logType,
      infoText
    } = data.data || {};
    
    const startIndex = (pageIndex - 1) * pageSize;
    let query;
    
    // 正确的查询顺序：先过滤，后排序
    if (start && end) {
      query = db.logger.where('timeStamp').between(start, end)
    } else if (start) {
      query = db.logger.where('timeStamp').aboveOrEqual(start)
    } else if (end) {
      query = db.logger.where('timeStamp').belowOrEqual(end)
    } else {
      query = db.logger.orderBy('timeStamp')
    }
    query.reverse();
    
    // 筛选类型
    if (logType || infoText) {
      query = query.filter(friend => {
        let match = true;
        if (logType) {
          match = match && friend.logType.toLowerCase().includes(logType.toLowerCase());
        }
        if (infoText) {
          match = match && friend.loggerInfo.toLowerCase().includes(infoText.toLowerCase());
        }
        return match;
      });
    }
    
    try {
      const count = await query.count();
      const arr = await query.offset(startIndex).limit(pageSize).toArray();
      
      if (arr && serveInstrance.socket) {
        const compressedData = pako.gzip(JSON.stringify(arr));
        const uintArray = new Uint8Array(compressedData);
        const CHUNK_SIZE = 32768; // 32KB 分块大小
        const totalChunks = Math.ceil(uintArray.length / CHUNK_SIZE);
        let currentChunk = 1;
        let offset = 0;
        
        // 分块发送数据
        while (currentChunk <= totalChunks) {
          const chunk = uintArray.subarray(offset, offset + CHUNK_SIZE);
          const chunkString = String.fromCharCode.apply(null, chunk);
          
          serveInstrance.socket.emit('send', {
            compressed: 'chunk',
            dataList: btoa(chunkString),
            total: count,
            pageIndex,
            pageSize,
            chunkInfo: {
              currentChunk,
              totalChunks,
              size: uintArray.length,
            }
          });
          
          currentChunk += 1;
          offset += CHUNK_SIZE;
        }
      }
    } catch (error) {
      console.error('查询数据失败:', error);
    }
  },
  
  close: () => {
    if (serveInstrance && serveInstrance.socket) {
      serveInstrance.socket.disconnect();
      serveInstrance = null;
      socket = null;
    }
    return { success: true, message: 'WebSocket已关闭' };
  },
};

// 处理来自主线程的消息
self.onmessage = async function(e) {
  debugger
  const { type, data, messageId } = e.data;
  
  try {
    let result;
    
    switch (type) {
      case 'init_db':
        result = await dbOperations.init(data);
        break;
      case 'log':
        result = await dbOperations.log(data);
        break;
      case 'get':
        result = await dbOperations.get(...data);
        break;
      case 'get_date':
        result = await dbOperations.getDate(data);
        break;
      case 'update_by_id':
        result = await dbOperations.updateById(...data);
        break;
      case 'connect_socket':
        result = socketOperations.connect(data);
        break;
      case 'close_socket':
        result = socketOperations.close();
        break;
      case 'update_database':
        result = await dbOperations.updateDatabase();
        break;
      default:
        result = { success: false, message: '未知的操作类型' };
    }
    
    // 将结果发送回主线程
    self.postMessage({
      type: 'response',
      originalType: type,
      messageId,
      result
    });
  } catch (error) {
    self.postMessage({
      type: 'error',
      originalType: type,
      messageId,
      error: error.message
    });
  }
};

// 导出必要的API供主线程使用
self.dbOperations = dbOperations;
self.socketOperations = socketOperations;