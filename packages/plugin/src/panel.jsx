import React, { useState, useEffect } from 'react'

export function Panel({ orca }) {
  const [topics, setTopics] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [ledgerStatus, setLedgerStatus] = useState({ running: false })

  useEffect(() => {
    checkStatus()
    loadTopics()
    
    // 每 5 秒刷新状态
    const interval = setInterval(checkStatus, 5000)
    return () => clearInterval(interval)
  }, [])

  async function checkStatus() {
    try {
      const status = await orca.pluginRequest('ledger.status', {})
      setLedgerStatus(status)
    } catch (err) {
      setLedgerStatus({ running: false, error: err.message })
    }
  }

  async function startLedger() {
    try {
      await orca.pluginRequest('ledger.start', {})
      await checkStatus()
      await loadTopics()
    } catch (err) {
      setError(err.message)
    }
  }

  async function stopLedger() {
    try {
      await orca.pluginRequest('ledger.stop', {})
      await checkStatus()
      setTopics([])
    } catch (err) {
      setError(err.message)
    }
  }

  async function loadTopics() {
    try {
      setLoading(true)
      const topicIds = await orca.storage.get('topics') || []
      
      const { readFile } = await import('node:fs/promises')
      const { join, homedir } = await import('node:path')
      const LEDGER_DIR = join(homedir(), '.orca-ledger')
      
      const port = await readFile(join(LEDGER_DIR, 'port'), 'utf-8')
      const globalToken = await readFile(join(LEDGER_DIR, 'token'), 'utf-8')
      const baseURL = `http://127.0.0.1:${port}`
      
      const topicsData = []
      for (const topicId of topicIds) {
        const res = await fetch(`${baseURL}/topic/${topicId}`, {
          headers: { 'Authorization': `Bearer ${globalToken}` },
        })
        if (res.ok) {
          topicsData.push(await res.json())
        }
      }
      
      setTopics(topicsData)
      setError(null)
    } catch (err) {
      setError(err.message)
    } finally {
      setLoading(false)
    }
  }

  return (
    <div style={{ padding: 20, fontFamily: 'system-ui, sans-serif' }}>
      {/* Ledger 状态栏 */}
      <div style={{
        marginBottom: 20,
        padding: 12,
        borderRadius: 8,
        backgroundColor: ledgerStatus.running ? '#e8f5e9' : '#ffebee',
        border: `1px solid ${ledgerStatus.running ? '#4caf50' : '#f44336'}`,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div>
            <span style={{ 
              display: 'inline-block',
              width: 10,
              height: 10,
              borderRadius: '50%',
              backgroundColor: ledgerStatus.running ? '#4caf50' : '#f44336',
              marginRight: 8,
            }} />
            <strong>Ledger</strong>
            <span style={{ marginLeft: 10, color: '#666', fontSize: 14 }}>
              {ledgerStatus.running 
                ? `运行中 (端口 ${ledgerStatus.port})` 
                : '未运行'}
            </span>
          </div>
          <div>
            {ledgerStatus.running ? (
              <button 
                onClick={stopLedger}
                style={{
                  padding: '6px 16px',
                  backgroundColor: '#f44336',
                  color: '#fff',
                  border: 'none',
                  borderRadius: 4,
                  cursor: 'pointer',
                }}
              >
                停止
              </button>
            ) : (
              <button 
                onClick={startLedger}
                style={{
                  padding: '6px 16px',
                  backgroundColor: '#4caf50',
                  color: '#fff',
                  border: 'none',
                  borderRadius: 4,
                  cursor: 'pointer',
                }}
              >
                启动
              </button>
            )}
          </div>
        </div>
      </div>

      {/* 错误提示 */}
      {error && (
        <div style={{ 
          marginBottom: 15,
          padding: 10,
          backgroundColor: '#ffebee',
          borderRadius: 4,
          color: '#c62828',
        }}>
          {error}
          <button onClick={loadTopics} style={{ marginLeft: 10 }}>
            重试
          </button>
        </div>
      )}

      {/* 操作按钮 */}
      {ledgerStatus.running && (
        <div style={{ marginBottom: 20 }}>
          <button onClick={loadTopics} style={{ marginRight: 10 }}>
            刷新
          </button>
          <button onClick={() => orca.commands.execute('maestro.topic')}>
            新建话题
          </button>
        </div>
      )}

      {/* 内容 */}
      {!ledgerStatus.running ? (
        <div style={{ 
          padding: 40, 
          textAlign: 'center', 
          color: '#999',
        }}>
          <p>Ledger 未运行</p>
          <p style={{ fontSize: 14 }}>点击上方「启动」按钮开始</p>
        </div>
      ) : loading ? (
        <div style={{ padding: 20 }}>加载中...</div>
      ) : topics.length === 0 ? (
        <div style={{ padding: 20 }}>
          <p>暂无话题</p>
          <button onClick={() => orca.commands.execute('maestro.topic')}>
            新建话题
          </button>
        </div>
      ) : (
        <div>
          {topics.map(({ topic, lines }) => (
            <div key={topic.id} style={{ 
              marginBottom: 30,
              padding: 15,
              border: '1px solid #e0e0e0',
              borderRadius: 8,
              backgroundColor: topic.status === 'done' ? '#f0f9f0' : '#fff',
            }}>
              <div style={{ marginBottom: 10 }}>
                <h3 style={{ margin: 0, display: 'inline' }}>
                  {topic.goal}
                </h3>
                <span style={{ 
                  marginLeft: 10,
                  padding: '2px 8px',
                  borderRadius: 4,
                  fontSize: 12,
                  backgroundColor: topic.status === 'done' ? '#4caf50' : '#ff9800',
                  color: '#fff',
                }}>
                  {topic.status}
                </span>
              </div>

              <div style={{ fontSize: 14, color: '#666', marginBottom: 10 }}>
                边界: {topic.boundaries || '无'}
              </div>

              <div style={{ fontSize: 14, marginBottom: 15 }}>
                验收标准:
                <ul style={{ margin: '5px 0', paddingLeft: 20 }}>
                  {topic.acceptance.map((a, i) => (
                    <li key={i}>{a}</li>
                  ))}
                </ul>
              </div>

              <div>
                <strong>线 ({lines.length})</strong>
                {lines.map(line => (
                  <div key={line.id} style={{
                    marginTop: 10,
                    padding: 10,
                    border: '1px solid #e0e0e0',
                    borderRadius: 4,
                    backgroundColor: getLineColor(line.status),
                  }}>
                    <div style={{ marginBottom: 5 }}>
                      <strong>{line.id}</strong>
                      {line.workerId && (
                        <span style={{ 
                          marginLeft: 10,
                          fontSize: 12,
                          color: '#666',
                        }}>
                          @{line.workerId}
                        </span>
                      )}
                      <span style={{ 
                        marginLeft: 10,
                        padding: '2px 6px',
                        borderRadius: 3,
                        fontSize: 11,
                        backgroundColor: getStatusColor(line.status),
                        color: '#fff',
                      }}>
                        {line.status}
                      </span>
                      {line.rejectCount > 0 && (
                        <span style={{ marginLeft: 5, color: '#f44336' }}>
                          ⚠️ 打回 {line.rejectCount} 次
                        </span>
                      )}
                    </div>

                    <div style={{ fontSize: 13, marginBottom: 5 }}>
                      {line.spec}
                    </div>

                    {line.evidence.length > 0 && (
                      <div style={{ fontSize: 12, color: '#666' }}>
                        证据: {line.evidence.length} 项
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function getLineColor(status) {
  switch (status) {
    case 'accepted': return '#e8f5e9'
    case 'rejected': return '#ffebee'
    case 'needs-owner': return '#fff3e0'
    case 'running': return '#e3f2fd'
    case 'reported': return '#f3e5f5'
    default: return '#fafafa'
  }
}

function getStatusColor(status) {
  switch (status) {
    case 'accepted': return '#4caf50'
    case 'rejected': return '#f44336'
    case 'needs-owner': return '#ff9800'
    case 'running': return '#2196f3'
    case 'reported': return '#9c27b0'
    case 'verifying': return '#00bcd4'
    default: return '#9e9e9e'
  }
}
