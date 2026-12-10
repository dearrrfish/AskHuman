window.__ModuleLoader__.load({
  id: '@askhuman/dsh',
  factory(require) {
    const { createElement: h, useEffect, useId, useRef, useState } = require('react')
    const locale = 'askhuman.dsh'
    const en = {
      summary: 'Choose which DeepSeek Harness sessions AskHuman handles.',
      takeover: 'Question takeover',
      off: 'Off',
      selected: 'Selected sessions',
      all: 'All',
      allHint: 'AskHuman handles eligible questions in all sessions, including future sessions.',
      offHint: 'Harness handles questions while takeover is off.',
      selectedHint: 'AskHuman handles eligible questions only in the sessions you select.',
      scope: 'Session scope',
      selectedCount: '{count} selected',
      zeroSelected: 'No sessions selected. Harness handles all questions.',
      search: 'Filter by title or workspace',
      currentSession: 'Current session',
      unlistedSession: 'Outside the available session list',
      pendingSession: 'Previously selected',
      sessionsLoading: 'Loading sessions…',
      sessionsEmpty: 'No compatible sessions are available.',
      sessionsNoMatch: 'No available sessions match this filter.',
      confirmStop: 'End-of-turn confirmation',
      confirmStopHint: 'In covered sessions, AskHuman asks whether to continue when an agent is ready to end its turn.',
      on: 'On',
      advanced: 'Advanced settings',
      path: 'Executable path',
      pathSummary: 'Executable path · {mode}',
      automatic: 'Automatic discovery',
      manual: 'Specify manually',
      automaticHint: 'AskHuman is discovered on the Host PATH.',
      pathHint: 'Enter the absolute path to AskHuman on the Host. Leave it blank for automatic discovery.',
      save: 'Save and apply',
      saving: 'Saving…',
      saved: 'Settings saved and applied.',
      discard: 'Discard edits',
      failed: 'Could not save settings. Your edits are still here. Try again.',
      pathFailed: 'Could not save settings. Check that the executable path is absolute on the Host, or leave it blank for automatic discovery.',
      conflict: 'The Host settings changed while you were editing. Review the current values before saving.',
      current: 'Current Host settings',
      keepEdit: 'Keep my edits',
      loading: 'Loading AskHuman settings…',
      unavailable: 'AskHuman settings are unavailable. Check that the AskHuman component is running.',
      readOnly: 'This connection has read-only access to AskHuman settings.',
    }
    const zh = {
      summary: '选择 AskHuman 接管哪些 DeepSeek Harness 会话。',
      takeover: '提问接管',
      off: '关闭',
      selected: '指定会话',
      all: '全部',
      allHint: 'AskHuman 接管所有会话中符合条件的提问，包括今后创建的会话。',
      offHint: '接管关闭时，提问由 Harness 处理。',
      selectedHint: 'AskHuman 只接管所选会话中符合条件的提问。',
      scope: '会话范围',
      selectedCount: '已选 {count} 个',
      zeroSelected: '当前未选择会话，所有提问仍由 Harness 处理。',
      search: '按标题或工作区筛选',
      currentSession: '当前会话',
      unlistedSession: '离线或不可用',
      pendingSession: '已保留的会话',
      sessionsLoading: '正在读取会话…',
      sessionsEmpty: '没有可用的兼容会话。',
      sessionsNoMatch: '没有匹配的可用会话。',
      confirmStop: '回合结束确认',
      confirmStopHint: '在已接管的会话中，Agent 准备结束回合时，AskHuman 会询问是否继续。',
      on: '开启',
      advanced: '高级设置',
      path: '程序路径',
      pathSummary: '程序路径 · {mode}',
      automatic: '自动发现',
      manual: '手动指定',
      automaticHint: '从 Host 的 PATH 查找 AskHuman。',
      pathHint: '填写 Host 上 AskHuman 程序的绝对路径。留空时自动发现。',
      save: '保存并应用',
      saving: '正在保存…',
      saved: '设置已保存并应用。',
      discard: '放弃编辑',
      failed: '保存失败，编辑已保留。请重试。',
      pathFailed: '保存失败。请确认填写的是 Host 上的绝对路径，或留空让 AskHuman 自动发现。',
      conflict: '编辑期间 Host 上的设置已更改。请查看当前值，再决定是否保存。',
      current: 'Host 当前设置',
      keepEdit: '保留我的编辑',
      loading: '正在读取 AskHuman 设置…',
      unavailable: 'AskHuman 设置暂不可用。请确认 AskHuman 组件正在运行。',
      readOnly: '当前连接只能读取 AskHuman 设置。',
    }
    const styles = `
      .askhuman-settings {
        display: grid; gap: 0; width: 100%; max-width: 42rem; min-width: 0;
        color: var(--dsw-alias-label-primary);
      }
      .askhuman-settings p, .askhuman-settings dl, .askhuman-settings dd { margin: 0; }
      .askhuman-settings p, .askhuman-settings dd, .askhuman-settings span { overflow-wrap: anywhere; }
      .askhuman-settings .ah-muted { color: var(--dsw-alias-label-secondary); font-size: .875em; }
      .askhuman-settings .ah-card {
        min-width: 0; padding: 0 16px; border-radius: 12px;
        background: var(--dsw-alias-settings-card-fill);
        border: .5px solid var(--dsw-alias-settings-card-stroke);
      }
      .askhuman-settings .ah-section { display: grid; gap: 8px; min-width: 0; padding: 14px 0; }
      .askhuman-settings .ah-section + .ah-section,
      .askhuman-settings .ah-detail { border-top: .5px solid var(--dsw-alias-border-l2); }
      .askhuman-settings .ah-title { color: var(--dsw-alias-label-primary); font-weight: 600; }
      .askhuman-settings .ah-segment-field, .askhuman-settings .ah-picker { min-width: 0; margin: 0; padding: 0; border: 0; }
      .askhuman-settings legend { margin: 0 0 8px; padding: 0; }
      .askhuman-settings .ah-segments {
        display: flex; flex-wrap: wrap; box-sizing: border-box; width: fit-content; max-width: 100%; gap: 3px;
        padding: 3px; border-radius: 9px; background: var(--dsw-alias-bg-multi-select);
      }
      .askhuman-settings .ah-segment { position: relative; display: flex; flex: 1 1 auto; min-width: 0; }
      .askhuman-settings .ah-segment input { position: absolute; opacity: 0; inset: 0; width: 100%; height: 100%; margin: 0; }
      .askhuman-settings .ah-segment span {
        display: grid; place-items: center; width: 100%; min-height: 34px; box-sizing: border-box;
        padding: 4px 12px; border-radius: 7px; color: var(--dsw-alias-label-secondary); text-align: center;
      }
      .askhuman-settings .ah-segment input:checked + span {
        background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground);
      }
      .askhuman-settings .ah-segment input:enabled, .askhuman-settings button:enabled { cursor: pointer; }
      .askhuman-settings .ah-segment input:disabled + span { opacity: .72; }
      .askhuman-settings :is(input, button, summary):focus-visible,
      .askhuman-settings .ah-segment input:focus-visible + span {
        outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px;
      }
      .askhuman-settings .ah-picker { display: grid; gap: 8px; margin-top: 2px; }
      .askhuman-settings .ah-list {
        max-block-size: 17rem; overflow: auto;
        border: .5px solid var(--dsw-alias-border-l2); border-radius: 8px;
        background: var(--dsw-alias-bg-layer-1);
      }
      .askhuman-settings .ah-row {
        display: flex; align-items: center; justify-content: space-between;
        gap: 12px; min-width: 0;
      }
      .askhuman-settings .ah-row input[type=checkbox] {
        flex: none; width: 16px; height: 16px; margin: 0; accent-color: var(--dsw-alias-link);
      }
      .askhuman-settings .ah-session { padding: 8px 12px; }
      .askhuman-settings .ah-session + .ah-session { border-top: .5px solid var(--dsw-alias-border-l2); }
      .askhuman-settings .ah-session-text { display: grid; min-width: 0; gap: 2px; }
      .askhuman-settings .ah-session-title { display: flex; flex-wrap: wrap; align-items: baseline; column-gap: 8px; }
      .askhuman-settings .ah-current { color: var(--dsw-alias-link); font-size: .875em; }
      .askhuman-settings summary {
        display: flex; align-items: center; flex-wrap: wrap; gap: 8px;
        padding: 14px 0; cursor: pointer; list-style: none;
      }
      .askhuman-settings summary::-webkit-details-marker { display: none; }
      .askhuman-settings summary::before {
        content: ''; width: 5px; height: 5px; flex: none; margin-inline-end: 2px;
        border: solid var(--dsw-alias-label-secondary); border-width: 1.5px 1.5px 0 0;
        transform: rotate(45deg);
      }
      .askhuman-settings details[open] summary::before { transform: rotate(135deg); }
      .askhuman-settings summary .ah-muted { margin-inline-start: auto; }
      .askhuman-settings .ah-advanced-body { display: grid; gap: 8px; min-width: 0; padding-bottom: 14px; }
      .askhuman-settings .ah-text, .askhuman-settings button {
        box-sizing: border-box; min-width: 0; min-height: 36px; padding: 6px 12px; border-radius: 8px;
        font: inherit; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1);
        border: .5px solid var(--dsw-alias-border-l4);
      }
      .askhuman-settings .ah-text { width: 100%; }
      .askhuman-settings button.ah-switch {
        flex: 0 0 36px; min-height: 20px; padding: 2px; border: 0; border-radius: 999px;
        background: var(--dsw-alias-border-l3); corner-shape: round;
      }
      .askhuman-settings button.ah-switch[aria-checked=true] { background: var(--dsw-alias-brand-primary); }
      .askhuman-settings button.ah-switch:disabled { opacity: .5; }
      .askhuman-settings .ah-switch span {
        display: block; width: 16px; height: 16px; border-radius: 50%; corner-shape: round;
        background: var(--dsw-alias-switch-thumb);
      }
      .askhuman-settings .ah-switch[aria-checked=true] span {
        margin-inline-start: auto; background: var(--dsw-alias-label-primary-foreground);
      }
      .askhuman-settings .ah-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
      .askhuman-settings .ah-footer { display: grid; gap: 10px; min-width: 0; padding: 12px 0 0; }
      .askhuman-settings button.ah-primary:enabled {
        color: var(--dsw-alias-label-primary-foreground); background: var(--dsw-alias-button-primary-fill);
      }
      .askhuman-settings button:disabled { color: var(--dsw-alias-label-secondary); }
      .askhuman-settings .ah-notice {
        display: grid; gap: 8px; padding: 10px 12px; border-radius: 8px;
        background: var(--dsw-alias-bg-layer-1); border: .5px solid var(--dsw-alias-border-l2);
      }
      .askhuman-settings .ah-host-values { display: grid; gap: 4px; }
      .askhuman-settings .ah-host-values dt { flex: 0 1 auto; }
      .askhuman-settings .ah-host-values dd { min-width: 0; text-align: end; }
      @media (hover: hover) {
        .askhuman-settings button:enabled:not(.ah-switch):hover { background: var(--dsw-alias-interactive-bg-hover-solid); }
        .askhuman-settings button.ah-primary:enabled:hover { background: var(--dsw-alias-button-primary-hover); }
        .askhuman-settings .ah-section.ah-row:has(.ah-switch:enabled),
        .askhuman-settings .ah-session:has(input:enabled) { cursor: pointer; }
        .askhuman-settings .ah-session:has(input:enabled):hover { background: var(--dsw-alias-interactive-bg-hover); }
      }
      @media (pointer: coarse) {
        .askhuman-settings .ah-text { font-size: max(1em, 16px); }
        .askhuman-settings .ah-segment span, .askhuman-settings button { min-height: 40px; }
      }
      @media (forced-colors: active) {
        .askhuman-settings .ah-segment input:checked + span { outline: 1px solid; outline-offset: -1px; font-weight: 600; }
      }
    `

    const fields = ['enabled', 'sessionIds', 'confirmStop', 'executable']

    function readValues(value) {
      return {
        enabled: value?.enabled === true,
        sessionIds: Array.isArray(value?.sessionIds) ? [...new Set(value.sessionIds)] : null,
        confirmStop: value?.confirmStop === true,
        executable: value?.executable ?? '',
      }
    }

    function sameValue(left, right) {
      if (!Array.isArray(left) || !Array.isArray(right)) {
        return left === right
      }
      const rightIds = new Set(right)
      return left.length === right.length && left.every(id => rightIds.has(id))
    }

    function changedFields(saved, values) {
      return fields.filter(field => Object.hasOwn(values, field) && !sameValue(values[field], saved[field]))
    }

    function settingOps(changed, values, inherited) {
      return changed.map(field => {
        if (field === 'sessionIds' && values.sessionIds === null && inherited?.sessionIds == null) {
          return { op: 'unset', path: [field] }
        }
        return { op: 'set', path: [field], value: values[field] }
      })
    }

    function editDraft(base, revision, previous, update) {
      const values = { ...previous, ...update }
      if (update?.enabled === false) {
        delete values.sessionIds
      }
      const changed = changedFields(base, values)
      if (!changed.length) {
        return null
      }
      // An explicit enable choice couples the mode and scope, including after a conflict.
      const enabling = values.enabled === true && (changed.includes('enabled') || changed.includes('sessionIds'))
      const edits = Object.fromEntries(fields
        .filter(field => changed.includes(field) || (enabling && (field === 'enabled' || field === 'sessionIds')))
        .map(field => [field, Object.hasOwn(values, field) ? values[field] : base[field]]))
      return { base, revision, edits }
    }

    function takeoverMode(values) {
      if (!values.enabled) {
        return 'off'
      }
      return values.sessionIds === null ? 'all' : 'selected'
    }

    function chooseTakeover(mode, value, saved) {
      if (mode === 'off') {
        return { enabled: false }
      }
      return { enabled: true, sessionIds: mode === 'all' ? null : value.sessionIds ?? saved.sessionIds ?? [] }
    }

    function availableSession(session) {
      return session && session.origin !== 'subagent' && session.formatStatus !== 'migration-required'
        && typeof session.cwd === 'string' && /^(?:[\\/]|[a-zA-Z]:[\\/])/.test(session.cwd)
        && !/[\p{Cc}\p{Cs}]/u.test(session.cwd)
    }

    function currentSessionId(state) {
      return Object.values(state.byId).find(session => (session.retainedBy.mainView ?? 0) > 0)?.id
    }

    function orderedSessions(ids, byId, current) {
      const sessions = ids.map(id => byId[id]).filter(availableSession)
      const index = sessions.findIndex(session => session.id === current)
      if (index > 0) {
        sessions.unshift(...sessions.splice(index, 1))
      }
      return sessions
    }

    function Segments({ label, options, value, disabled, describedBy, onChange, t }) {
      const name = useId()
      return h('fieldset', { className: 'ah-segment-field', disabled, 'aria-describedby': describedBy },
        h('legend', { className: 'ah-title' }, t(label)),
        h('div', { className: 'ah-segments' }, options.map(option =>
          h('label', { className: 'ah-segment', key: option },
            h('input', { type: 'radio', name, value: option, checked: value === option, onChange: () => onChange(option) }),
            h('span', null, t(option)),
          ),
        )),
      )
    }

    function SessionPicker({ useSessions, sessionIds, savedSessionIds, editable, onChange, t }) {
      const ids = useSessions(state => state.ids)
      const byId = useSessions(state => state.byId)
      const phase = useSessions(state => state.phase)
      const current = useSessions(currentSessionId)
      const [query, setQuery] = useState('')
      const sessions = orderedSessions(ids, byId, current)
      const availableIds = new Set(sessions.map(session => session.id))
      const unlisted = [...new Set([...sessionIds, ...(savedSessionIds ?? [])])]
        .filter(id => !availableIds.has(id))
      const selected = new Set(sessionIds)
      const filter = query.trim().toLocaleLowerCase()
      const matches = sessions.filter(session =>
        [session.title, session.displayTitle, session.cwd].some(text => text?.toLocaleLowerCase().includes(filter)))

      function toggle(id, checked) {
        onChange(checked ? [...sessionIds, id] : sessionIds.filter(value => value !== id))
      }

      function row(id, title, detail, isCurrent) {
        return h('label', { className: 'ah-row ah-session', key: id },
          h('span', { className: 'ah-session-text' },
            h('span', { className: 'ah-session-title' },
              title, isCurrent && h('span', { className: 'ah-current' }, t('currentSession')),
            ),
            h('span', { className: 'ah-muted' }, detail),
          ),
          h('input', {
            type: 'checkbox', checked: selected.has(id), disabled: !editable,
            onChange: event => toggle(id, event.currentTarget.checked),
          }),
        )
      }

      const listedRows = matches.map(session =>
        row(session.id, session.title || session.displayTitle, session.cwd, session.id === current))
      const unlistedRows = unlisted.map(id => row(id, id, t(phase === 'pending' ? 'pendingSession' : 'unlistedSession'), false))
      const currentFirst = matches[0]?.id === current && current !== undefined
      const rows = currentFirst
        ? [listedRows[0], ...unlistedRows, ...listedRows.slice(1)]
        : [...unlistedRows, ...listedRows]

      return h('fieldset', { className: 'ah-picker' },
        h('legend', { className: 'ah-title' }, t('scope')),
        h('p', { className: 'ah-muted', 'aria-live': 'polite' },
          sessionIds.length ? t('selectedCount', { count: sessionIds.length }) : t('zeroSelected'),
        ),
        sessions.length > 0 && h('input', {
          className: 'ah-text', type: 'search', value: query, placeholder: t('search'), 'aria-label': t('search'),
          onChange: event => setQuery(event.currentTarget.value),
          onKeyDown: event => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault()
            }
          },
        }),
        rows.length > 0 && h('div', { className: 'ah-list' }, rows),
        phase === 'pending' && h('p', { className: 'ah-muted', role: 'status' }, t('sessionsLoading')),
        phase === 'ready' && !sessions.length && h('p', { className: 'ah-muted' }, t('sessionsEmpty')),
        sessions.length > 0 && !matches.length && h('p', { className: 'ah-muted', role: 'status' }, t('sessionsNoMatch')),
      )
    }

    function Settings({ form, t, useSessions }) {
      const id = useId()
      const advanced = useRef(null)
      const pathInput = useRef(null)
      const saving = useRef(false)
      const [draft, setDraft] = useState(null)
      const [feedback, setFeedback] = useState(null)
      const [editingPath, setEditingPath] = useState(false)

      function focusPath(useInput = true) {
        if (advanced.current) {
          advanced.current.open = true
          const input = useInput ? pathInput.current : null
          const target = input ?? advanced.current.firstElementChild
          target?.focus()
        }
      }

      useEffect(() => {
        if (feedback === 'pathFailed') {
          focusPath()
        }
      }, [feedback])

      const state = form?.state
      if (state?.status !== 'ready') {
        return h('p', { role: state?.status === 'loading' ? 'status' : 'alert' },
          t(state?.status === 'loading' ? 'loading' : 'unavailable'),
        )
      }
      const saved = readValues(state.value)
      const value = { ...saved, ...draft?.edits }
      const changed = changedFields(saved, value)
      const dirty = changed.length > 0
      const pending = feedback === 'saving'
      const editable = state.writable && !pending
      const conflict = !pending && dirty && draft.revision !== state.revision
      const mode = takeoverMode(value)
      const pathMode = value.executable || editingPath ? 'manual' : 'automatic'

      function change(edits) {
        const active = dirty ? draft : null
        setDraft(editDraft(active?.base ?? saved, active?.revision ?? state.revision, active?.edits, edits))
        setFeedback(null)
      }

      async function save(event) {
        event.preventDefault()
        if (saving.current || !editable || !dirty || conflict) {
          return
        }
        saving.current = true
        setFeedback('saving')
        try {
          const ops = settingOps(changed, value, state.base)
          if (await form.mutate(ops, draft.revision)) {
            setDraft(null)
            setEditingPath(false)
            setFeedback('saved')
            return
          }
        } catch {
          // Transport failures and Host refusals both leave the draft available.
        } finally {
          saving.current = false
        }
        setFeedback(changed.includes('executable') ? 'pathFailed' : 'failed')
      }

      function keepEdit() {
        setDraft(editDraft(saved, state.revision, draft.edits))
        setFeedback(null)
        if (changed.includes('executable')) {
          focusPath()
        }
      }

      function discard() {
        setDraft(null)
        setEditingPath(false)
        setFeedback(null)
        if (changed.includes('executable')) {
          focusPath(Boolean(saved.executable))
        }
      }

      function choosePath(mode) {
        setEditingPath(mode === 'manual')
        if (mode === 'automatic') {
          change({ executable: '' })
        }
      }

      const takeoverHint = {
        off: 'offHint',
        selected: 'selectedHint',
        all: 'allHint',
      }[mode]
      const failed = feedback === 'failed' || feedback === 'pathFailed'

      return h('form', { className: 'askhuman-settings', 'aria-label': t('takeover'), onSubmit: save },
        h('style', null, styles),
        h('div', { className: 'ah-card' },
          h('div', { className: 'ah-section' },
            h(Segments, {
              label: 'takeover', options: ['off', 'selected', 'all'], value: mode, disabled: !editable,
              describedBy: `${id}-takeover`, onChange: next => change(chooseTakeover(next, value, saved)), t,
            }),
            h('p', { className: 'ah-muted', id: `${id}-takeover` }, t(takeoverHint)),
            mode === 'selected' && h(SessionPicker, {
              useSessions, sessionIds: value.sessionIds, savedSessionIds: saved.sessionIds, editable,
              onChange: sessionIds => change({ sessionIds }), t,
            }),
          ),
          h('label', { className: 'ah-section ah-row' },
            h('span', { className: 'ah-session-text' },
              h('span', { className: 'ah-title', id: `${id}-confirm` }, t('confirmStop')),
              h('span', { className: 'ah-muted', id: `${id}-confirm-hint` }, t('confirmStopHint')),
            ),
            h('button', {
              type: 'button', role: 'switch', className: 'ah-switch', disabled: !editable,
              'aria-checked': value.confirmStop, 'aria-labelledby': `${id}-confirm`, 'aria-describedby': `${id}-confirm-hint`,
              onClick: () => change({ confirmStop: !value.confirmStop }),
            }, h('span', { 'aria-hidden': true })),
          ),
          h('details', { className: 'ah-detail', ref: advanced },
            h('summary', null,
              h('span', { className: 'ah-title' }, t('advanced')),
              h('span', { className: 'ah-muted' }, t('pathSummary', { mode: t(value.executable ? 'manual' : 'automatic') })),
            ),
            h('div', { className: 'ah-advanced-body' },
              h(Segments, {
                label: 'path', options: ['automatic', 'manual'], value: pathMode, disabled: !editable,
                describedBy: `${id}-path-hint`, onChange: choosePath, t,
              }),
              pathMode === 'manual' && h('input', {
                className: 'ah-text', ref: pathInput, value: value.executable, readOnly: !editable,
                'aria-label': t('path'), 'aria-describedby': `${id}-path-hint`,
                autoComplete: 'off', spellCheck: false,
                onChange: event => {
                  setEditingPath(true)
                  change({ executable: event.currentTarget.value })
                },
              }),
              h('p', { className: 'ah-muted', id: `${id}-path-hint` }, t(pathMode === 'manual' ? 'pathHint' : 'automaticHint')),
            ),
          ),
        ),
        h('div', { className: 'ah-footer' },
          conflict && h('div', { className: 'ah-notice', role: 'alert' },
            h('p', null, t('conflict')),
            h('p', { className: 'ah-title' }, t('current')),
            h('dl', { className: 'ah-host-values ah-muted' },
              h('div', { className: 'ah-row' }, h('dt', null, t('takeover')), h('dd', null, t(takeoverMode(saved)))),
              saved.sessionIds?.length > 0 && h('div', { className: 'ah-row' },
                h('dt', null, t('selectedCount', { count: saved.sessionIds.length })), h('dd', null, saved.sessionIds.join(', ')),
              ),
              h('div', { className: 'ah-row' }, h('dt', null, t('confirmStop')), h('dd', null, t(saved.confirmStop ? 'on' : 'off'))),
              h('div', { className: 'ah-row' }, h('dt', null, t('path')), h('dd', null, saved.executable || t('automatic'))),
            ),
          ),
          !conflict && failed && h('p', { className: 'ah-notice', role: 'alert' }, t(feedback)),
          feedback === 'saved' && h('p', { role: 'status' }, t('saved')),
          state.writable ? h('div', { className: 'ah-actions' },
            (conflict || failed) && h('button', { type: 'button', onClick: discard }, t('discard')),
            conflict && h('button', { type: 'button', onClick: keepEdit }, t('keepEdit')),
            h('button', { className: 'ah-primary', type: 'submit', disabled: !editable || !dirty || conflict }, t(pending ? 'saving' : 'save')),
          ) : h('p', { className: 'ah-muted' }, t('readOnly')),
        ),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(locale, { en, zh }))
        const t = ctx.locale.bind(locale)
        ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config', key: '@askhuman/dsh#askhuman-dsh', locale,
        }, ({ view, form, useSessions }) => view === 'page' ? h(Settings, { form, t, useSessions }) : t('summary')))
      },
    }
  },
})
