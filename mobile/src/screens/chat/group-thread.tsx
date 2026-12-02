import { useEffect, useState } from 'react'
import { ActivityIndicator, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, Text, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import type { Room } from '../../connection.ts'
import { useTeam } from '../../team/context.tsx'
import { t } from '../../ui/i18n.ts'
import { useTheme, type as typeScale } from '../../ui/tokens.ts'
import { Dock } from './dock.tsx'
import { Composer } from './composer.tsx'
import { Markdown } from './markdown.tsx'

interface Line { seq?: number; kind?: string; text?: string; name?: string }
interface Thread { root?: Line; rows: Line[]; active: boolean }

export function GroupThread({ room, rootSeq, close }: { room: Room; rootSeq: number; close: () => void }) {
  const { call, onFeed, team } = useTeam()
  const { p } = useTheme()
  const [thread, setThread] = useState<Thread>()
  const [error, setError] = useState<string>()
  const [sending, setSending] = useState(false)
  const address = { roomId: room.id, rootSeq }
  const read = () => call('group-thread-rows', address) as Promise<Thread>
  useEffect(() => {
    let disposed = false
    let request = 0
    const refresh = () => {
      const id = ++request
      void read().then(value => {
        if (!disposed && id === request) setThread(value)
      }, failure => {
        if (!disposed && id === request) setError(String(failure?.message ?? failure))
      })
    }
    refresh()
    const off = onFeed?.((event, data) => {
      if ((event === 'thread.line' || event === 'turn.state') && data?.roomId === room.id && data.threadId === rootSeq) refresh()
    })
    return () => { disposed = true; off?.() }
  }, [call, onFeed, room.id, rootSeq])

  const send = async (text: string) => {
    setSending(true)
    setError(undefined)
    try { await call('group-thread-send', { ...address, text }) }
    catch (failure) { setError(String(failure instanceof Error ? failure.message : failure)) }
    finally { setSending(false) }
  }
  const approvals = (team?.work?.approvals ?? []).filter(item => item.roomId === room.id && item.threadId === rootSeq)
  const question = Object.values(team?.questions ?? {}).find(item => item.roomId === room.id && item.threadId === rootSeq)
  const [expanded, expand] = useState<string | null>(null)
  const lines = thread === undefined ? [] : [thread.root, ...thread.rows].filter((line): line is Line => line !== undefined)
  return (
    <Modal animationType="slide" onRequestClose={close}>
      <SafeAreaView style={{ flex: 1, backgroundColor: p.main }}>
        <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: 16, borderBottomWidth: 1, borderColor: p.line }}>
            <Text accessibilityRole="header" style={[typeScale.headerTitle, { color: p.ink }]}>{t('Thread')}</Text>
            <Pressable accessibilityRole="button" onPress={close} hitSlop={10}><Text style={{ color: p.accent }}>{t('Close')}</Text></Pressable>
          </View>
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16, gap: 12 }} keyboardShouldPersistTaps="handled">
            {thread === undefined && error === undefined ? <ActivityIndicator color={p.accent} /> : null}
            {lines.map((line, index) => (
              <View key={line.seq ?? index} style={{ padding: 12, backgroundColor: p.card, borderRadius: 12 }}>
                <Text style={[typeScale.small, { color: p.ink2 }]}>{line.name ?? (line.kind === 'user' ? t('You') : 'DS Bot')}</Text>
                {line.text ? <Markdown text={line.text} p={p} textColor={p.ink} /> : <Text style={{ color: p.ink2 }}>{t(line.kind === 'resumed' ? 'Picking up after a restart' : line.kind === 'stopped' ? 'Stopped' : 'Finished')}</Text>}
              </View>
            ))}
            {error ? <Text accessibilityRole="alert" style={{ color: p.danger }}>{error}</Text> : null}
          </ScrollView>
          {question !== undefined || approvals.length > 0 ? <Dock question={question} sessionId={question?.sessionId ?? room.id} approvals={approvals} call={call} p={p} expanded={expanded} onExpand={expand} /> : null}
          {thread !== undefined && !sending ? <Composer name={room.name} running={thread.active} canQueue={false} canStop={thread.active} canAttach={false}
            onSend={send} onStop={() => { void call('group-thread-stop', address).catch(failure => setError(String(failure?.message ?? failure))) }} p={p} /> : null}
        </KeyboardAvoidingView>
      </SafeAreaView>
    </Modal>
  )
}
