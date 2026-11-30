import { useSyncExternalStore } from 'react'
import { AppState } from 'react-native'

function subscribe(update: () => void) {
  const subscription = AppState.addEventListener('change', update)
  return () => subscription.remove()
}

function isActive() {
  return AppState.currentState !== 'background' && AppState.currentState !== 'inactive'
}

export function useAppActive() {
  return useSyncExternalStore(subscribe, isActive, isActive)
}
