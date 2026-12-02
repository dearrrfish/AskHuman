export const VERSION = 1
export const MAX_FRAME_BYTES = 64 * 1024
const MAX_ITEMS = 12

const questionFields = ['id', 'question', 'header', 'detail', 'options', 'multiSelect', 'intent']
const optionFields = ['label', 'description']
const answerFields = ['questionIndex', 'selectedIndices', 'custom']

export function hasFields(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every(key => fields.includes(key))
}

function isText(value) {
  return typeof value === 'string' && value.isWellFormed()
    && /\P{White_Space}/u.test(value) && !/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u.test(value)
}

export function isIdentity(value) {
  return isText(value) && !/\p{Cc}/u.test(value) && value.trim() === value
}

export function isStableId(value) {
  return isIdentity(value) && Buffer.byteLength(value) <= 1024 && !/\p{White_Space}/u.test(value)
}

export function snapshotQuestions(items) {
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_ITEMS) {
    return undefined
  }
  const questions = []
  const ids = new Set()
  let multiSelect
  for (const item of items) {
    if (!hasFields(item, questionFields) || item.intent !== undefined || !isStableId(item.id)
      || ids.has(item.id) || !isText(item.question)
      || (item.header !== undefined && !isText(item.header))
      || (item.detail !== undefined && !isText(item.detail))
      || (item.multiSelect !== undefined && typeof item.multiSelect !== 'boolean')) {
      return undefined
    }
    ids.add(item.id)
    const question = { id: item.id, question: item.question }
    if (item.header !== undefined) {
      question.header = item.header
    }
    if (item.detail !== undefined) {
      question.detail = item.detail
    }
    if (item.options !== undefined) {
      if (!Array.isArray(item.options) || item.options.length > MAX_ITEMS) {
        return undefined
      }
      const labels = new Set()
      question.options = []
      for (const option of item.options) {
        if (!hasFields(option, optionFields) || !isIdentity(option.label) || labels.has(option.label)
          || (option.description !== undefined && !isText(option.description))) {
          return undefined
        }
        labels.add(option.label)
        question.options.push({ label: option.label, ...option.description === undefined ? {} : { description: option.description } })
      }
      if (question.options.length > 0) {
        const mode = item.multiSelect === true
        if (multiSelect !== undefined && multiSelect !== mode) {
          return undefined
        }
        multiSelect = mode
      }
    }
    if (item.multiSelect !== undefined) {
      question.multiSelect = item.multiSelect
    }
    questions.push(question)
  }
  return questions
}

export function mapAnswers(questions, items) {
  if (!Array.isArray(items) || items.length > questions.length) {
    return undefined
  }
  const answers = questions.map(({ id }) => ({ id, selected: [] }))
  const seen = new Set()
  for (const item of items) {
    if (!hasFields(item, answerFields)) {
      return undefined
    }
    const { questionIndex, selectedIndices, custom } = item
    if (!Number.isInteger(questionIndex) || questionIndex < 0 || questionIndex >= questions.length
      || seen.has(questionIndex) || !Array.isArray(selectedIndices)
      || (custom !== undefined && !isText(custom))
      || (selectedIndices.length === 0 && custom === undefined)) {
      return undefined
    }
    seen.add(questionIndex)
    const { id, options = [], multiSelect } = questions[questionIndex]
    if (selectedIndices.length > options.length
      || (!multiSelect && selectedIndices.length + Number(custom !== undefined) > 1)) {
      return undefined
    }
    const selected = []
    const indices = new Set()
    for (const index of selectedIndices) {
      if (!Number.isInteger(index) || index < 0 || index >= options.length || indices.has(index)) {
        return undefined
      }
      selected.push(options[index].label)
      indices.add(index)
    }
    answers[questionIndex] = { id, selected, ...custom === undefined ? {} : { custom } }
  }
  return { answers }
}

export function encodeFrame(frame) {
  const serialized = `${JSON.stringify(frame)}\n`
  if (Buffer.byteLength(serialized) > MAX_FRAME_BYTES) {
    throw new Error('AskHuman frame exceeds the byte limit.')
  }
  return serialized
}

export async function* readFrames(stream) {
  const line = Buffer.allocUnsafe(MAX_FRAME_BYTES - 1)
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let length = 0
  for await (const chunk of stream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    let start = 0
    while (start < bytes.length) {
      const newline = bytes.indexOf(0x0a, start)
      const end = newline === -1 ? bytes.length : newline
      if (length + end - start > line.length) {
        throw new Error('AskHuman frame exceeds the byte limit.')
      }
      bytes.copy(line, length, start, end)
      length += end - start
      if (newline === -1) {
        break
      }
      yield JSON.parse(decoder.decode(line.subarray(0, length)))
      length = 0
      start = newline + 1
    }
  }
  if (length > 0) {
    throw new Error('AskHuman frame ended before its newline.')
  }
}
