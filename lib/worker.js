import Dexie from 'dexie';
import io from 'socket.io-client';
import pako from 'pako';
import './utils/global.js';

// 处理来自主线程的消息
self.onmessage = async function(e) {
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

// 初始化数据库
let db = null;
let serveInstrance = {};

// 数据库操作处理
const dbOperations = {
  init: async (props) => {
    const {
      databaseName = 'log',
      expirationTime = 7,
    } = props;
    
    db = new Dexie(databaseName);
    db.version(1).stores({
      tLogger: '++id, timeStamp,time',
      tLoggerData: '++id, loggerId, timeStamp'
    });
    
    db.tLogger = db.table('tLogger');
    db.tLoggerData = db.table('tLoggerData');
    db.expirationTime = expirationTime * 24 * 3600 * 1000;
    
    // 清除过期日志
    await dbOperations.updateDatabase();
    
    return { success: true, message: '数据库初始化成功' };
  },
  
  updateDatabase: async () => {
    if (!db) return { success: false, message: '数据库未初始化' };
    
    try {
      const filterDate = new Date(Date.now() - db.expirationTime).getTime();
      // 清理logger表过期数据
      await db.tLogger.where('timeStamp').below(filterDate).delete();
      // 清理loggerData表过期数据
      await db.tLoggerData.where('timeStamp').below(filterDate).delete();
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
      
      // 计算loggerInfo的大小（以KB为单位）
      const loggerInfoSizeKB = new Blob([loggerInfo]).size / 1024;
      const shouldSaveToNewTable = loggerInfoSizeKB > 10;
      
      // 构建logger表的数据
      const loggerData = {
        timeStamp,
        time: new Date(timeStamp).format('yyyy-MM-dd hh:mm:ss'),
        logType,
        hasLoggerData: shouldSaveToNewTable,
        hasRecordEvent: !!recordEvent,
        hasInfoData: !!infoData,
        loggerInfo:'',
      };
      
      // 如果loggerInfo未超过10KB，还是存在logger表中
      if (!shouldSaveToNewTable) {
        loggerData.loggerInfo = loggerInfo;
      }
      
      const addedId = await db.tLogger.add(loggerData);
      
      // 如果loggerInfo超过10KB或有recordEvent/infoData，保存到新表
      if (shouldSaveToNewTable || recordEvent || infoData) {
        await db.tLoggerData.add({
          loggerId: addedId,
          loggerInfo: shouldSaveToNewTable ? loggerInfo : '',
          recordEvent,
          infoData,
          timeStamp
        });
      }
      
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
        itemList = await db.tLogger.toArray() || [];
      } else {
        let startTime, endTime;
        startTime = new Date(start).getTime() || undefined;
        
        if (end) {
          endTime = new Date(end).getTime() + 999 || undefined;
        } else {
          endTime = new Date().getTime() + 999 || undefined;
        }
        
        const query = db.tLogger.where('timeStamp');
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
      
      // 关联查询 tLoggerData 表，获取 loggerInfo 字段
      if (itemList.length > 0) {
        const loggerIds = itemList.map(item => item.id);
        const loggerDataList = await db.tLoggerData.where('loggerId').anyOf(loggerIds).toArray();
        
        // 构建 loggerId 到 loggerData 的映射
        const loggerDataMap = new Map();
        loggerDataList.forEach(item => {
          loggerDataMap.set(item.loggerId, item);
        });
        
        // 将 loggerInfo 合并到 itemList 中的对应项
        itemList.forEach(item => {
          const loggerData = loggerDataMap.get(item.id);
          if (loggerData && loggerData.loggerInfo) {
            item.loggerInfo = loggerData.loggerInfo;
          }
        });
      }
      
      return { success: true, data: itemList };
    } catch (error) {
      return { success: false, message: error.message };
    }
  },
  
  // 修改 dbOperations.getDate 方法
  getDate: async (dateString) => {
    if (!db) return { success: false, message: '数据库未初始化' };
    
    try {
      let itemList;
      
      if (typeof dateString === 'string') {
        const start = new Date(dateString + ' 00:00:00').getTime() || undefined;
        const end = new Date(dateString + ' 23:59:59').getTime() + 999 || undefined;
        
        itemList = await db.tLogger
          .where('timeStamp')
          .between(start, end)
          .toArray() || [];
      } else {
        itemList = await db.tLogger.toArray() || [];
      }
      
      // 关联查询 tLoggerData 表，获取 loggerInfo 字段
      if (itemList.length > 0) {
        const loggerIds = itemList.map(item => item.id);
        const loggerDataList = await db.tLoggerData.where('loggerId').anyOf(loggerIds).toArray();
        
        // 构建 loggerId 到 loggerData 的映射
        const loggerDataMap = new Map();
        loggerDataList.forEach(item => {
          loggerDataMap.set(item.loggerId, item);
        });
        
        // 将 loggerInfo 合并到 itemList 中的对应项
        itemList.forEach(item => {
          const loggerData = loggerDataMap.get(item.id);
          if (loggerData && loggerData.loggerInfo) {
            item.loggerInfo = loggerData.loggerInfo;
          }
        });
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
      // 分离需要存储在关联表中的字段
      const { recordEvent, infoData, loggerInfo, ...loggerFields } = item;
      
      // 构建需要更新的logger表数据
      const loggerUpdateData = { ...loggerFields };
      
      // 如果包含需要存储在关联表中的字段，更新标识字段
      let needUpdateLoggerData = false;
      
      if (recordEvent !== undefined) {
        loggerUpdateData.hasRecordEvent = !!recordEvent;
        needUpdateLoggerData = true;
      }
      
      if (infoData !== undefined) {
        loggerUpdateData.hasInfoData = !!infoData;
        needUpdateLoggerData = true;
      }
      
      if (loggerInfo !== undefined) {
        // 计算loggerInfo的大小（以KB为单位）
        const loggerInfoSizeKB = new Blob([loggerInfo]).size / 1024;
        const shouldSaveToNewTable = loggerInfoSizeKB > 10;
        
        loggerUpdateData.hasLoggerData = shouldSaveToNewTable;
        
        // 如果loggerInfo未超过10KB，还是存在logger表中
        if (!shouldSaveToNewTable) {
          loggerUpdateData.loggerInfo = loggerInfo;
        } else {
          // 如果之前loggerInfo存储在logger表中，现在需要移到关联表，需要清空logger表中的loggerInfo
          if (existingLogger.loggerInfo && !existingLogger.hasLoggerData) {
            loggerUpdateData.loggerInfo = '';
          }
          needUpdateLoggerData = true;
        }
      }
      
      // 更新logger表
      await db.tLogger.update(id, loggerUpdateData);
      
      // 如果有需要存储在关联表中的数据，更新或创建关联表记录
      if (needUpdateLoggerData || recordEvent !== undefined || infoData !== undefined || loggerInfo !== undefined) {
        // 检查关联表中是否已存在记录
        const existingLoggerData = await db.tLoggerData.where('loggerId').equals(id).first();
        
        // 构建关联表数据
        const loggerDataUpdate = {
          loggerId: id,
          timeStamp: Date.now()
        };
        
        // 添加需要更新的字段
        if (recordEvent !== undefined) {
          loggerDataUpdate.recordEvent = recordEvent;
        }
        
        if (infoData !== undefined) {
          loggerDataUpdate.infoData = infoData;
        }
        
        if (loggerInfo !== undefined && loggerUpdateData.hasLoggerData) {
          loggerDataUpdate.loggerInfo = loggerInfo;
        }
        
        // 更新或创建关联表记录
        if (existingLoggerData) {
          await db.tLoggerData.update(existingLoggerData.id, loggerDataUpdate);
        } else {
          await db.tLoggerData.add(loggerDataUpdate);
        }
      }
      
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
      zId,
      version
    } = props;
    
    if (serveInstrance.socket) {
      return { success: true, point: serveInstrance.point };
    }
    
    serveInstrance = {
      ...serveInstrance,
      db,
      room : room + '_' + zId,
      zId,
      version,
      serveUrl: serveUrl + '/user',
      point: 'socket.io未连上，请等几秒重试',
      isOpenRealLog: false,
    };
    const socket = io(serveInstrance.serveUrl, {
      path: '/logdb/socket.io',
      query: { roomId: serveInstrance.room, type: 'user' ,zId,version},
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
      socket.on('queryDetail', ({ data }) => {
        socketOperations.queryDetail(data);
      }),
      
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
  
  // 通用的分包和压缩传输函数
  sendCompressedData: (socket, eventName, data, parmas = {}) => {
    const compressedData = pako.gzip(JSON.stringify(data));
    const uintArray = new Uint8Array(compressedData);
    const CHUNK_SIZE = 32768; // 32KB 分块大小
    const totalChunks = Math.ceil(uintArray.length / CHUNK_SIZE);
    let currentChunk = 1;
    let offset = 0;
    
    // 分块发送数据
    while (currentChunk <= totalChunks) {
      const chunk = uintArray.subarray(offset, offset + CHUNK_SIZE);
      const chunkString = String.fromCharCode.apply(null, chunk);
      socket.emit(eventName, {
        compressed: 'chunk',
        data: btoa(chunkString),
        chunkInfo: {
          currentChunk,
          totalChunks,
          size: uintArray.length,
        },
        ...parmas
      });
      
      currentChunk += 1;
      offset += CHUNK_SIZE;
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
      infoText,
      isSaveDataMode = false
    } = data.data || {};
    
    const startIndex = (pageIndex - 1) * pageSize;
    let query;
    
    // 正确的查询顺序：先过滤，后排序
    if (start && end) {
      query = db.tLogger.where('timeStamp').between(start, end)
    } else if (start) {
      query = db.tLogger.where('timeStamp').aboveOrEqual(start)
    } else if (end) {
      query = db.tLogger.where('timeStamp').belowOrEqual(end)
    } else {
      query = db.tLogger.orderBy('timeStamp')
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
      
      // 如果不是省流模式，需要关联查询loggerData表的数据
      if (!isSaveDataMode && arr.length > 0) {
        const loggerIds = arr.map(item => item.id);
        const loggerDataList = await db.tLoggerData.where('loggerId').anyOf(loggerIds).toArray();
        
        // 构建loggerId到loggerData的映射
        const loggerDataMap = new Map();
        loggerDataList.forEach(item => {
          loggerDataMap.set(item.loggerId, item);
        });
        
        // 合并数据
        arr.forEach(item => {
          const loggerData = loggerDataMap.get(item.id);
          if (loggerData) {
            if (item.hasLoggerData && loggerData.loggerInfo) {
              item.loggerInfo = loggerData.loggerInfo;
              item.hasLoggerData = false;
            }
            if (item.hasRecordEvent && loggerData.recordEvent) {
              item.recordEvent = loggerData.recordEvent;
              item.hasRecordEvent = false;
            }
            if (item.hasInfoData && loggerData.infoData) {
              item.infoData = loggerData.infoData;
              item.hasInfoData = false;
            }
          }
        });
      }
      
      if (arr && serveInstrance.socket) {
        // 使用抽离的压缩传输函数
        socketOperations.sendCompressedData(
          serveInstrance.socket,
          'send',
          arr,
          {
            total: count,
            pageIndex,
            pageSize
          }
        );
      }
    } catch (error) {
      console.error('查询数据失败:', error);
    }
  },
  
  queryDetail: async (data = {}) => {
    if (!db || !serveInstrance) return;
    
    const {
      id:loggerId,
    } = data.data || {};
    
    // 从关联表中查询数据
    const loggerData = await db.tLoggerData.where('loggerId').equals(loggerId).first();
    const responseData = loggerData
    
    // 使用抽离的压缩传输函数
    socketOperations.sendCompressedData(
      serveInstrance.socket,
      'send_detail',
      responseData,
      {
        id:loggerId,
      }
    );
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



// 导出必要的API供主线程使用
self.dbOperations = dbOperations;
self.socketOperations = socketOperations;