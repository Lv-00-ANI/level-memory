// 复现报告里的缺陷：withDeadline 的 timer.unref() 让硬截止在有/无其他句柄时行为不同。
import { withDeadline } from '../src/features/shared/math.js'

/** 永不 settle 的 Promise。 */
const hang = () => new Promise(() => {})

const mode = process.argv[2] ?? 'alone'

if (mode === 'alone') {
  // 进程里只剩这个定时器：按报告的判断，事件循环会先结束。
  try {
    await withDeadline(hang(), 30, () => new Error('timeout after 30ms'))
    console.log('resolved (unexpected)')
  } catch (error) {
    console.log('caught:', error.message)
  }
} else {
  // 有一个活跃句柄撑着事件循环。
  const keepAlive = setInterval(() => {}, 1000)
  try {
    await withDeadline(hang(), 30, () => new Error('timeout after 30ms'))
    console.log('resolved (unexpected)')
  } catch (error) {
    console.log('caught:', error.message)
  } finally {
    clearInterval(keepAlive)
  }
}
