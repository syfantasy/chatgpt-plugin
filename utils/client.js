import axios from 'axios'
import ChatGPTConfig from '../config/config.js'
import cfg from '../../../lib/config/config.js'

/** 机器人自身 QQ 号：优先事件自带 self_id，其次全局 Bot.uin（多账号时取第一个） */
function getBotUin (e) {
  const uin = e?.self_id
    || (Array.isArray(global.Bot?.uin) ? global.Bot.uin[0] : global.Bot?.uin)
    || ''
  return uin ? String(uin) : ''
}

/** Yunzai 配置的主人 QQ 列表（other.yaml masterQQ），透传给 chaite 作为默认主人 */
function getYunzaiMasters () {
  try {
    const list = cfg?.masterQQ || []
    return (Array.isArray(list) ? list : [list]).map(String).filter(Boolean)
  } catch {
    return []
  }
}

export class ChaiteClient {
  static instance = null
  embeddedModule = null
  storageCtx = null
  embeddedChecked = false

  static getInstance() {
    if (!ChaiteClient.instance) {
      ChaiteClient.instance = new ChaiteClient()
    }
    return ChaiteClient.instance
  }

  async checkEmbedded() {
    if (this.embeddedChecked) return Boolean(this.embeddedModule)
    this.embeddedChecked = true

    if (ChatGPTConfig.chaite.mode === 'http') {
      return false
    }

    try {
      const mod = await import('chaite')
      if (mod && mod.handleMessage && mod.groupHistoryBuffer) {
        this.embeddedModule = mod
        if (mod.bootstrap) {
          // 内嵌模式下拉起整套 Chaite 运行时（包含 Web 管理控制台与数据库）
          mod.bootstrap().catch((err) => {
            console.error('[ChatGPT-Plugin] Chaite 内嵌服务启动异常:', err)
          })
        } else if (mod.initChaiteStorage) {
          this.storageCtx = await mod.initChaiteStorage()
        }
        return true
      }
    } catch {
      // 未安装本地依赖，回退至 HTTP 模式
    }
    return false
  }

  get http() {
    const baseURL = (ChatGPTConfig.chaite.url || 'http://127.0.0.1:48370').replace(/\/+$/, '')
    const token = ChatGPTConfig.chaite.token || ''
    return axios.create({
      baseURL,
      timeout: ChatGPTConfig.chaite.timeout || 120000,
      headers: {
        'Content-Type': 'application/json',
        Authorization: token ? `Bearer ${token}` : '',
      },
    })
  }

  /**
   * 将 Yunzai/icqq 消息事件格式化为 Chaite 标准消息并推送到上下文缓冲池
   */
  async recordMessage(e) {
    if (!ChatGPTConfig.basic.enableGroupContext || !e.isGroup) return

    const payload = {
      message_type: 'group',
      sub_type: 'normal',
      group_id: e.group_id,
      user_id: e.user_id || e.sender?.user_id,
      message_id: e.message_id || Date.now(),
      time: e.time || Math.floor(Date.now() / 1000),
      raw_message: e.raw_message || e.msg || '',
      message: this.formatYunzaiMessageSegments(e),
      sender: {
        user_id: e.user_id || e.sender?.user_id,
        nickname: e.sender?.nickname || '',
        card: e.sender?.card || '',
        role: e.sender?.role || 'member',
        title: e.sender?.title || '',
        level: e.sender?.level || '',
      },
    }

    if (await this.checkEmbedded()) {
      try {
        await this.embeddedModule.groupHistoryBuffer.recordMessage(payload)
      } catch {}
      return
    }

    try {
      await this.http.post('/api/bridge/record', { event: payload }).catch(() => {})
    } catch {}
  }

  /**
   * 向 Chaite 发起对话请求 (自动适配本地依赖与远程 HTTP)
   */
  async chat(e, prompt, options = {}) {
    // 1. 本地依赖嵌入模式
    if (await this.checkEmbedded()) {
      const replies = []
      const botUin = getBotUin(e)
      const virtualAdapter = {
        getSelfId: () => botUin || 0,
        sendGroupMsg: async (_gid, msg) => replies.push(msg),
        sendPrivateMsg: async (_uid, msg) => replies.push(msg),
        replyMessage: async (_gid, messageId, text) => {
          const segs = [{ type: 'reply', data: { id: String(messageId) } }, { type: 'text', data: { text: String(text) } }]
          if (e.group && typeof e.group.sendMsg === 'function') {
            return e.group.sendMsg(segs)
          }
          replies.push(segs)
        },
        setReaction: async (messageId, emojiId, set = true) => {
          const eid = String(emojiId)
          const seq = e.seq ?? messageId ?? e.message_id
          // 1. ICQQ 原生群消息表情回应
          if (e.group && typeof e.group.setReaction === 'function') {
            return e.group.setReaction(seq, eid)
          }
          // 2. TRSS-Yunzai / OneBot 适配接口
          if (e.group && typeof e.group.setEmojiLike === 'function') {
            return e.group.setEmojiLike(messageId ?? e.message_id, eid, set)
          }
          if (e.bot && typeof e.bot.sendApi === 'function') {
            return e.bot.sendApi('set_msg_emoji_like', {
              message_id: Number(messageId ?? e.message_id),
              emoji_id: eid,
              set: set !== false,
            })
          }
          throw new Error('当前云崽协议端不支持贴表情回应')
        },
      }

      const chaiteEvent = {
        type: e.isGroup ? 'group_message' : 'private_message',
        userId: String(e.user_id || e.sender?.user_id),
        groupId: e.isGroup ? String(e.group_id) : undefined,
        messageId: e.message_id,
        text: prompt,
        raw: {
          message_type: e.isGroup ? 'group' : 'private',
          group_id: e.isGroup ? e.group_id : undefined,
          user_id: e.user_id || e.sender?.user_id,
          // 宿主运行时身份：chaite 面板未配置 botUin/masterUsers 时以这两项为默认
          self_id: botUin,
          masters: getYunzaiMasters(),
          message_id: e.message_id,
          raw_message: e.raw_message || prompt,
          message: this.formatYunzaiMessageSegments(e),
          sender: e.sender,
          _adapter: virtualAdapter,
        },
        client: virtualAdapter,
        sender: e.sender,
        presetId: options.presetId || ChatGPTConfig.chaite.defaultPreset || undefined,
        // handleMessage 及其错误分支通过 event.reply 发送回复，必须收集到 replies
        reply: async (msg) => {
          replies.push(msg)
        },
        replyTo: async (messageId, text) => virtualAdapter.replyMessage(e.group_id, messageId, text),
        react: async (emojiId, messageId, set = true) => {
          await virtualAdapter.setReaction(messageId ?? e.message_id, emojiId, set)
          return true
        },
      }

      // 优先复用 bootstrap() 建好的存储上下文（getStorageContext / globalThis 兜底），
      // 绝不能每次对话都 initChaiteStorage()——那会整层重建驱动与管理器（日志里
      // 反复出现的 "[Storage] initialized successfully" 就是它）
      const storageCtx =
        this.storageCtx ||
        this.embeddedModule.getStorageContext?.() ||
        globalThis.chaiteStorageCtx ||
        (await this.embeddedModule.initChaiteStorage?.())
      await this.embeddedModule.handleMessage(chaiteEvent, storageCtx)

      let replyText = ''
      const images = []
      let quote = false
      const appendSegment = (seg) => {
        if (seg?.type === 'text' && seg.data?.text) replyText += (replyText ? '\n' : '') + seg.data.text
        if (seg?.type === 'image' && seg.data?.file) images.push(seg.data.file)
      }
      for (const rep of replies) {
        if (typeof rep === 'string') {
          replyText += (replyText ? '\n' : '') + rep
        } else if (Array.isArray(rep)) {
          for (const seg of rep) appendSegment(seg)
        } else if (rep && typeof rep === 'object') {
          // chaite 主流程的回复约定是 event.reply({ text, reply })，必须处理对象形态
          if (rep.reply === true) quote = true
          if (typeof rep.text === 'string' && rep.text) {
            replyText += (replyText ? '\n' : '') + rep.text
          } else if (rep.type) {
            appendSegment(rep)
          }
        }
      }

      return { text: replyText, images, quote, replyMsgId: e.message_id }
    }

    // 2. HTTP 远程桥接模式
    const payload = {
      text: prompt,
      event: {
        message_type: e.isGroup ? 'group' : 'private',
        group_id: e.isGroup ? e.group_id : undefined,
        user_id: e.user_id || e.sender?.user_id,
        // 宿主运行时身份：chaite 面板未配置 botUin/masterUsers 时以这两项为默认
        self_id: getBotUin(e),
        masters: getYunzaiMasters(),
        message_id: e.message_id,
        time: e.time || Math.floor(Date.now() / 1000),
        raw_message: e.raw_message || e.msg || prompt,
        message: this.formatYunzaiMessageSegments(e),
        sender: {
          user_id: e.user_id || e.sender?.user_id,
          nickname: e.sender?.nickname || '',
          card: e.sender?.card || '',
          role: e.sender?.role || 'member',
          title: e.sender?.title || '',
          level: e.sender?.level || '',
        },
      },
      presetId: options.presetId || ChatGPTConfig.chaite.defaultPreset || undefined,
      isBym: options.isBym || false,
    }

    const res = await this.http.post('/api/bridge/chat', payload)
    if (res.data?.code !== 0 && res.data?.status !== 'success' && !res.data?.data) {
      throw new Error(res.data?.msg || res.data?.message || 'Chaite 处理异常')
    }

    const result = res.data?.data || res.data
    return {
      text: result.text || result.content || '',
      images: result.images || [],
      quote: Array.isArray(result.rawReplies) && result.rawReplies.some((r) => r && typeof r === 'object' && r.reply === true),
      replyMsgId: result.replyMsgId || e.message_id,
    }
  }

  /**
   * 重置当前用户或群的对话上下文
   */
  async reset(e, scope = 'group') {
    if (await this.checkEmbedded()) {
      if (e.isGroup && this.embeddedModule?.groupHistoryBuffer) {
        this.embeddedModule.groupHistoryBuffer.clear(e.group_id)
      }
      return '对话上下文已重置'
    }

    const payload = {
      scope,
      groupId: e.isGroup ? e.group_id : undefined,
      userId: e.user_id || e.sender?.user_id,
    }
    const res = await this.http.post('/api/bridge/reset', payload)
    return res.data?.msg || '对话上下文已重置'
  }

  /**
   * 获取管理面板免密登录链接
   */
  async getPanelUrl(hostOverride) {
    if (await this.checkEmbedded()) {
      const cfg = ChatGPTConfig.chaite
      const base = hostOverride || (cfg.url || 'http://127.0.0.1:48370').replace(/\/+$/, '')
      try {
        if (this.embeddedModule?.FrontEndAuthHandler && this.embeddedModule?.Chaite) {
          const authKey = this.embeddedModule.Chaite.getInstance?.().getGlobalConfig?.()?.getAuthKey?.() || 'chaite-key'
          const token = this.embeddedModule.FrontEndAuthHandler.generateJWT(authKey)
          return `${base}/#/?token=${encodeURIComponent(token)}`
        }
      } catch {}
      return `${base}/#/`
    }

    const res = await this.http.get('/api/bridge/panel-token')
    const token = res.data?.data?.token || res.data?.token
    const base = hostOverride || ChatGPTConfig.chaite.url.replace(/\/+$/, '')
    return `${base}/#/?token=${encodeURIComponent(token)}`
  }

  /**
   * 获取 Chaite 状态
   */
  async getStatus() {
    if (await this.checkEmbedded()) {
      return { status: 'online', mode: 'embedded', version: '2.0.0' }
    }
    const res = await this.http.get('/api/bridge/status')
    return res.data?.data || res.data
  }

  /**
   * 获取预设触发词列表（60s 缓存）
   * @returns [{ presetId, prefixes: string[], prefixAnywhere: boolean }]
   */
  async getPresetTriggers() {
    if (this._triggerCache && Date.now() - this._triggerCacheAt < 60000) {
      return this._triggerCache
    }
    let items = []
    if (await this.checkEmbedded()) {
      try {
        const storageCtx = globalThis.chaiteStorageCtx || this.storageCtx
        const presets = (await storageCtx?.presetManager?.listInstances?.()) || []
        items = presets
          .map(p => ({
            presetId: p.id,
            prefixes: Array.isArray(p.prefixes) && p.prefixes.length > 0
              ? p.prefixes.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim())
              : (typeof p.prefix === 'string' && p.prefix.trim() ? [p.prefix.trim()] : []),
            prefixAnywhere: p.prefixAnywhere !== false,
          }))
          .filter(x => x.prefixes.length > 0)
      } catch {}
    } else {
      try {
        const res = await this.http.get('/api/bridge/preset-triggers')
        items = res.data?.data?.items || []
      } catch {}
    }
    this._triggerCache = items
    this._triggerCacheAt = Date.now()
    return items
  }

  /**
   * 按预设触发词匹配消息（最长前缀优先，尊重"任意位置匹配"开关）
   * @returns { presetId, prompt } 或 null
   */
  async matchPresetTrigger(text) {
    const msg = String(text || '').trim()
    if (!msg) return null
    const items = await this.getPresetTriggers().catch(() => [])
    const flat = []
    for (const item of items) {
      for (const prefix of item.prefixes || []) {
        flat.push({ prefix, presetId: item.presetId, anywhere: item.prefixAnywhere !== false })
      }
    }
    flat.sort((a, b) => b.prefix.length - a.prefix.length)
    for (const t of flat) {
      const hit = t.anywhere ? msg.includes(t.prefix) : msg.startsWith(t.prefix)
      if (hit) {
        return { presetId: t.presetId, prompt: msg }
      }
    }
    return null
  }

  /**
   * 获取 Chaite 指令注册表（60s 缓存）。
   * 指令单一来源在 Chaite（src/commands.ts），宿主不再各自硬编码。
   */
  async getCommands() {
    const now = Date.now()
    if (this._cmdCache && now - this._cmdCacheAt < 60000) return this._cmdCache
    let registry = null

    if (await this.checkEmbedded()) {
      const m = this.embeddedModule
      if (m?.CHAITE_COMMANDS) {
        const prefix = m.getConfig?.()?.chat?.commandPrefix || '#'
        registry = { prefix, commands: m.CHAITE_COMMANDS }
      }
    }
    if (!registry) {
      try {
        const res = await this.http.get('/api/bridge/commands')
        const data = res.data?.data || res.data
        if (Array.isArray(data?.commands)) registry = data
      } catch {}
    }
    if (!registry) return { prefix: '#', commands: [] }

    this._cmdCache = registry
    this._cmdCacheAt = now
    return registry
  }

  /**
   * 匹配一条消息是否为 Chaite 注册表内的指令。
   * 命中返回 { command, alias, arg }，未命中返回 null。
   * 内嵌模式直接复用 Chaite 的匹配器，保证与 Chaite 分发行为完全一致。
   */
  async matchCommand(text) {
    const msg = String(text || '').trim()
    if (!msg) return null

    if (await this.checkEmbedded()) {
      const m = this.embeddedModule
      if (m?.matchChaiteCommand) {
        const prefix = m.getConfig?.()?.chat?.commandPrefix || '#'
        return m.matchChaiteCommand(msg, prefix)
      }
    }

    const { prefix, commands } = await this.getCommands()
    for (const cmd of commands) {
      for (const alias of cmd.aliases || []) {
        for (const p of Array.from(new Set([prefix, '#']))) {
          const base = `${p}${alias}`
          if (msg === base) return { command: cmd, alias, arg: '' }
          if (cmd.hasArgs && (msg.startsWith(`${base} `) || msg.startsWith(`${base}\n`))) {
            return { command: cmd, alias, arg: msg.slice(base.length).trim() }
          }
        }
      }
    }
    return null
  }

  /**
   * 把 Yunzai 的 message 数组或原生片段转为 OneBot/CQ 规范格式
   */
  formatYunzaiMessageSegments(e) {
    const segments = []
    const raw = e.message || []

    if (Array.isArray(raw)) {
      for (const seg of raw) {
        if (seg.type === 'text') {
          segments.push({ type: 'text', data: { text: seg.text || '' } })
        } else if (seg.type === 'image') {
          segments.push({ type: 'image', data: { file: seg.url || seg.file || '' } })
        } else if (seg.type === 'at') {
          segments.push({ type: 'at', data: { qq: String(seg.qq || '') } })
        } else if (seg.type === 'reply') {
          segments.push({ type: 'reply', data: { id: seg.id } })
        } else {
          segments.push(seg)
        }
      }
    } else if (typeof e.msg === 'string') {
      segments.push({ type: 'text', data: { text: e.msg } })
    }

    return segments
  }
}

export const chaiteClient = ChaiteClient.getInstance()
