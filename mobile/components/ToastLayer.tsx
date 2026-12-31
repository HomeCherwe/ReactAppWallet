import React, { useEffect } from 'react'
import Toast, { ToastShowParams } from 'react-native-toast-message'
import { toastConfig } from './ToastConfig'

/**
 * Where the app's messages are drawn. iOS puts a window (a native Modal) above the whole app, so a
 * message drawn by the app itself sits under it, unseen: every window has a layer of its own, and
 * the library uses the one that appeared last.
 *
 * A window often closes together with its message («Збережено»): then the message moves to the layer below.
 */
const JUST_SHOWN = 1000 // ms
let last: { params: ToastShowParams; at: number } | null = null

const show = Toast.show
Toast.show = params => {
  last = { params, at: Date.now() }
  show(params)
}

export default function ToastLayer({ topOffset = 58 }: { topOffset?: number }) {
  useEffect(
    () => () => {
      if (last && Date.now() - last.at < JUST_SHOWN) show(last.params)
    },
    []
  )
  return <Toast config={toastConfig} topOffset={topOffset} />
}
