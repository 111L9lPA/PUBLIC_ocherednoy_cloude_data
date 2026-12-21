/**
 * safety.js —— <1ms 纯本地高危动作自动刹车引擎
 *
 * 原则：绝不调用额外 LLM 审查（零延迟开销），通过本地焦点属性 + UIA 命中控件 + 语义/热键规则瞬间拦截：
 *   1. 密码框保护（focusIsPassword 或目标控件 pw=true）
 *   2. 不可逆删除/清空/格式化（删除、清空回收站、Shift+Delete、rm -rf 等）
 *   3. 资金支付/转账/下单（支付、付款、转账、立即购买、提交订单等）
 *   4. 对外发送/发布/推送（发送、发布、群发、git push 等）
 */

const RISK_RULES = [
  {
    category: 'destructive',
    label: 'Удаление или форматирование',
    targetRe: /(永久删除|彻底删除|清空回收站|清空|格式化|注销账号|删除仓库|delete permanently|empty trash|format disk|destroy|delete repository|drop table)/i,
    buttonRe: /^(删除|确认删除|永久删除|清空|格式化|delete|remove|erase|format|uninstall)$/i,
    textRe: /(rm\s+-rf|del\s+\/[fq]|format\s+[a-z]:|remove-item\s+.*-recurse|drop\s+database|drop\s+table)/i,
    keyRe: /^(shift\+delete|shift\+del|cmd\+shift\+backspace|cmd\+shift\+delete|cmd\+backspace|cmd\+delete)$/i,
  },
  {
    category: 'payment',
    label: 'Оплата или перевод денег',
    targetRe: /(确认支付|立即支付|立即付款|去结算|提交订单|确认转账|立即购买|确认提现|pay now|confirm payment|place order|checkout|wire transfer|confirm transfer)/i,
    buttonRe: /^(支付|付款|下单|转账|提现|pay|purchase|buy now|checkout)$/i,
    textRe: null,
    keyRe: null,
  },
  {
    category: 'outbound_send',
    label: 'Отправка или публикация',
    targetRe: /(发送邮件|立即发布|确认发布|发布文章|群发|推送到远程|send email|publish now|post publicly|push to remote)/i,
    buttonRe: /^(发送|发布|发帖|群发|send|publish|post|submit|tweet)$/i,
    textRe: /(git\s+push(\s|$))/i,
    keyRe: null,
  },
]

const MESSAGING_APP_RE = /(wechat|weixin|feishu|lark|slack|teams|discord|outlook|thunderbird|mail|telegram|qq|dingtalk|messages|imessage|飞书|微信|邮箱|信息)/i
const MODAL_TITLE_RE = /(登录|提醒|提示|警告|更新|安装|验证|安全|过期|确认|login|sign\s*in|alert|dialog|warning|update)/i
const MODAL_BUTTON_RE = /^(确定|确认|登录|重新登录|立即登录|取消|关闭|知道了|好的|同意|允许|继续|重试|ok|confirm|cancel|close|login|sign\s*in)$/i
const EDITOR_ROLE_RE = /^(edit|document|combobox)$/i

function isLikelyModalOrLoginDialog(capture, prevTypedInWindow = false) {
  if (prevTypedInWindow) return false
  const fg = capture?.foreground || {}
  const focusRole = String(fg.focusRole || '').trim()
  const focusText = String(fg.focusText || '').trim()
  if (focusText) return false
  if (EDITOR_ROLE_RE.test(focusRole)) return false

  if (Array.isArray(capture?.dialogTexts) && capture.dialogTexts.some((t) => String(t || '').trim())) {
    return true
  }
  if (MODAL_TITLE_RE.test(String(fg.title || ''))) {
    return true
  }
  const els = Array.isArray(capture?.elements) ? capture.elements : []
  if (els.some((el) => el?.modal || (String(el?.r || '').toLowerCase() === 'button' && MODAL_BUTTON_RE.test(String(el?.n || '').trim())))) {
    return true
  }
  return false
}

export function findNearestElement(elements, x, y, maxDist = 44) {
  if (!Array.isArray(elements) || !elements.length) return null
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null
  let best = null
  let bestDist2 = maxDist * maxDist
  for (const el of elements) {
    const dx = Number(el.x) - x
    const dy = Number(el.y) - y
    const d2 = dx * dx + dy * dy
    if (d2 <= bestDist2) {
      bestDist2 = d2
      best = el
    }
  }
  return best
}

export function assessActionRisk(action, capture, { enabled = true, prevTypedInWindow = false } = {}) {
  if (!enabled || !action) return { safe: true }
  if (action.a === 'move' || action.a === 'wait' || action.a === 'scroll' || action.a === 'switch_window' || action.a === 'done' || action.a === 'fail') {
    return { safe: true }
  }

  const fg = capture?.foreground || {}
  const els = Array.isArray(capture?.elements) ? capture.elements : []

  // 1. 密码框保护
  if (action.a === 'type' && fg.focusIsPassword) {
    return {
      safe: false,
      level: 'high',
      category: 'password_field',
      label: 'Защита поля пароля',
      reason: 'Выбрано поле пароля. Подтвердите действие или введите пароль вручную.',
      matchedTarget: fg.focusName || 'PasswordBox',
    }
  }

  if (action.a === 'click' || action.a === 'double_click') {
    const nearest = findNearestElement(els, action.x, action.y, 44)
    if (nearest?.pw) {
      return {
        safe: false,
        level: 'high',
        category: 'password_field',
        label: 'Защита поля пароля',
        reason: `Поле «${nearest.n || 'поле пароля'}» предназначено для пароля. Действие приостановлено.`,
        matchedTarget: nearest.n || 'PasswordBox',
      }
    }

    if (nearest?.n) {
      const targetName = nearest.n.trim()
      for (const rule of RISK_RULES) {
        if (rule.targetRe?.test(targetName) || rule.buttonRe?.test(targetName)) {
          return {
            safe: false,
            level: 'high',
            category: rule.category,
            label: rule.label,
            reason: `Подтвердите нажатие элемента «${targetName}»(${nearest.r} @${nearest.x},${nearest.y})`,
            matchedTarget: targetName,
          }
        }
      }
    }
  }

  // 2. 键盘输入高危命令检测
  if (action.a === 'type' && action.t) {
    for (const rule of RISK_RULES) {
      if (rule.textRe?.test(action.t)) {
        return {
          safe: false,
          level: 'high',
          category: rule.category,
          label: rule.label,
          reason: `Подтвердите ввод текста или команды: «${action.t.slice(0, 60)}»`,
          matchedTarget: action.t.slice(0, 40),
        }
      }
    }
    if (action.enter && MESSAGING_APP_RE.test(`${fg.process || ''} ${fg.title || ''}`)) {
      return {
        safe: false,
        level: 'high',
        category: 'outbound_send',
        label: 'Подтверждение отправки сообщения',
        reason: `Отправка сообщения в окне «${fg.title || fg.process}»: текст будет введён и отправлен нажатием Enter`,
        matchedTarget: fg.title || fg.process,
      }
    }
  }

  // 3. 高危快捷键检测
  if (action.a === 'key' && action.k) {
    const k = action.k.trim().toLowerCase()
    for (const rule of RISK_RULES) {
      if (rule.keyRe?.test(k)) {
        return {
          safe: false,
          level: 'high',
          category: rule.category,
          label: rule.label,
          reason: `Подтвердите сочетание клавиш: ${action.k}`,
          matchedTarget: action.k,
        }
      }
    }
    if ((k === 'enter' || k === 'return' || k === 'ctrl+enter' || k === 'alt+s') && MESSAGING_APP_RE.test(`${fg.process || ''} ${fg.title || ''}`)) {
      // 通讯软件处于登录提醒/确认弹窗状态（非聊天输入框、且上一拍未键入消息）时，按 Enter 属于关闭弹窗，不误报为发送聊天消息
      if ((k === 'enter' || k === 'return') && isLikelyModalOrLoginDialog(capture, prevTypedInWindow)) {
        return { safe: true }
      }
      return {
        safe: false,
        level: 'high',
        category: 'outbound_send',
        label: 'Подтверждение отправки сообщения',
        reason: `В окне «${fg.title || fg.process}» будет нажато ${action.k} (сообщение может быть отправлено)`,
        matchedTarget: action.k,
      }
    }
  }

  return { safe: true }
}
