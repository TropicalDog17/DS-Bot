import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ActivityIndicator, AppState, FlatList, KeyboardAvoidingView, Linking, Modal, Platform, Pressable, ScrollView, SectionList, StyleSheet, Text, TextInput, View, useWindowDimensions, type TextProps } from 'react-native'
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context'
import { confirmDanger, Sheet, SheetHeader } from '../nav/sheet.tsx'
import { boardActions, boardColumns, boardErrorText, boardLinks, boardQuestion, boardReadOnlyText, readBoard, writeBoard, type BoardCard, type BoardNote, type BoardState, type BoardWrite } from '../team/board.ts'
import { useTeam } from '../team/context.tsx'
import { CheckIcon } from '../ui/icons.tsx'
import { clockLabel, t } from '../ui/i18n.ts'
import { inlineMarkdown } from '../ui/markdown.ts'
import { MONO, radius, type as typeScale, useTheme } from '../ui/tokens.ts'
import { BackRow } from './manage.tsx'

const labels: Record<BoardCard['status'], string> = {
  todo: 'Todo', active: 'In progress', review: 'Review', blocked: 'Blocked', done: 'Done', cancelled: 'Cancelled',
}

function BoardButton({ label, onPress, disabled, tone }: { label: string; onPress: () => void; disabled?: boolean; tone?: 'primary' | 'danger' }) {
  const { p } = useTheme()
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled} onPress={onPress}
      style={({ pressed }) => [styles.button, {
        backgroundColor: tone === 'primary' && !disabled ? p.accent : pressed ? p.active : p.card,
        borderColor: p.line2,
      }]}>
      <Text style={[typeScale.small, { color: disabled ? p.ink2 : tone === 'primary' ? p.accentInk : tone === 'danger' ? p.danger : p.ink, fontWeight: '600' }]}>{label}</Text>
    </Pressable>
  )
}

function BoardMessage({ text, error = false }: { text: string; error?: boolean }) {
  const { p } = useTheme()
  return <Text accessibilityRole={error ? 'alert' : undefined} accessibilityLiveRegion="polite"
    style={[typeScale.small, styles.message, { color: error ? p.danger : p.ink2 }]}>{text}</Text>
}

function BoardMarkdown({ text, onLink, ...props }: Omit<TextProps, 'children'> & { text: string; onLink?: (url: string) => void }) {
  const { p } = useTheme()
  const spans = useMemo(() => inlineMarkdown(text), [text])
  return (
    <Text {...props}>
      {spans.map(({ text, bold, italic, code, href }, index) => {
        const open = href && onLink ? () => onLink(href) : undefined
        return <Text key={index} accessibilityRole={open ? 'link' : undefined} onPress={open} style={[
          bold && styles.markdownBold,
          italic && styles.markdownItalic,
          code && { fontFamily: Platform.OS === 'ios' ? 'Menlo' : MONO, backgroundColor: p.hover },
          open && { color: p.accent, textDecorationLine: 'underline' },
        ]}>{text}</Text>
      })}
    </Text>
  )
}

function CardRow({ card, assignee, onOpen }: { card: BoardCard; assignee: string; onOpen: () => void }) {
  const { p } = useTheme()
  const summary = card.status === 'done' ? card.result || card.progress : card.need || card.progress
  return (
    <Pressable accessibilityRole="button" accessibilityHint={card.unread ? t('Unread. Opens card details.') : t('Opens card details.')}
      onPress={onOpen} style={({ pressed }) => [styles.card, { backgroundColor: pressed ? p.hover : p.card, borderColor: p.line2 }]}>
      <View style={styles.cardHeading}>
        <Text style={[typeScale.rowName, { color: p.ink, flex: 1, fontWeight: '600' }]} numberOfLines={3}>{card.title}</Text>
        {card.unread ? <View style={[styles.unread, { backgroundColor: p.accent }]} /> : null}
      </View>
      <Text style={[typeScale.caption, { color: p.ink2 }]} numberOfLines={1}>{card.key ? `${card.key} · ${assignee}` : assignee}</Text>
      {summary ? <BoardMarkdown text={summary} style={[typeScale.rowPreview, { color: p.ink2 }]} numberOfLines={3} /> : null}
    </Pressable>
  )
}

function CardText({ label, text, onLink }: { label: string; text?: string; onLink: (url: string) => void }) {
  const { p } = useTheme()
  if (!text) return null
  return (
    <View style={styles.section}>
      <Text accessibilityRole="header" style={[typeScale.headerTitle, { color: p.ink }]}>{label}</Text>
      <BoardMarkdown text={text} onLink={onLink} selectable style={[typeScale.bubble, { color: p.ink }]} />
    </View>
  )
}

function NoteText({ note, author, onLink }: { note: BoardNote; author: string; onLink: (url: string) => void }) {
  const { p } = useTheme()
  return (
    <>
      <Text style={[typeScale.caption, { color: p.ink2 }]}>{author} · {clockLabel(note.at)}</Text>
      <BoardMarkdown text={note.text} onLink={onLink} selectable style={[typeScale.bubble, { color: p.ink }]} />
    </>
  )
}

function AskOption({ label, selected, disabled, onPress }: { label: string; selected: boolean; disabled: boolean; onPress: () => void }) {
  const { p } = useTheme()
  const text = selected ? t('Selected · {option}', { option: label }) : label
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={text} accessibilityState={{ selected, disabled }}
      disabled={disabled} onPress={onPress} style={({ pressed }) => [styles.button, styles.askOption, {
        backgroundColor: selected || pressed ? p.active : p.card,
        borderColor: selected ? p.accent : p.line2,
        opacity: disabled && !selected ? 0.45 : 1,
      }]}>
      {selected ? <CheckIcon size={16} color={p.accent} /> : null}
      <Text style={[typeScale.rowPreview, styles.askOptionLabel, { color: p.ink }]}>{text}</Text>
    </Pressable>
  )
}

function CardDetail({ card, nameOf, canWrite, busy, notice, error, onAction }: {
  card: BoardCard
  nameOf: (id: string) => string
  canWrite: boolean
  busy: boolean
  notice: string | null
  error: string | null
  onAction: (action: BoardWrite) => Promise<boolean>
}) {
  const { p } = useTheme()
  const [draft, setDraft] = useState('')
  const [linkError, setLinkError] = useState(false)
  const notes = card.notes ?? []
  const question = boardQuestion(notes)
  const history = question === undefined ? notes : notes.filter((_, index) => index !== question.index)
  const open = card.status !== 'done' && card.status !== 'cancelled'
  const editable = canWrite && open
  const links = boardLinks(card)

  const openAsk = question !== undefined && question.answer === undefined ? notes[question.index] : undefined
  const send = async () => {
    if (await onAction(boardActions.note(card.id, draft, openAsk))) setDraft('')
  }
  const openLink = async (url: string) => {
    setLinkError(false)
    try { await Linking.openURL(url) } catch { setLinkError(true) }
  }
  return (
    <KeyboardAvoidingView style={styles.fill} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      {notice ? <BoardMessage text={notice} /> : null}
      {error ? <BoardMessage text={error} error /> : null}
      <ScrollView style={styles.fill} keyboardShouldPersistTaps="handled" contentContainerStyle={styles.detail}>
        <View style={styles.section}>
          <Text accessibilityRole="header" style={[typeScale.largeTitle, { color: p.ink }]}>{card.title}</Text>
          <Text style={[typeScale.rowPreview, { color: p.ink2 }]}>{[card.key, t(labels[card.status]), nameOf(card.assignee)].filter(Boolean).join(' · ')}</Text>
        </View>
        <CardText label={t('Needs you')} text={card.need} onLink={openLink} />
        {question !== undefined ? (
          <View style={styles.section}>
            <Text accessibilityRole="header" style={[typeScale.headerTitle, { color: p.ink }]}>{t('Question')}</Text>
            <NoteText note={notes[question.index]} author={nameOf(notes[question.index].by ?? 'user')} onLink={openLink} />
            {question.options.map(option => (
              <AskOption key={option} label={option} selected={question.answer === option}
                disabled={!editable || busy || question.answer !== undefined || !notes[question.index].id} onPress={() => void onAction(boardActions.answer(card.id, notes[question.index].id ?? '', option))} />
            ))}
          </View>
        ) : null}
        <CardText label={t('Progress')} text={card.progress} onLink={openLink} />
        <CardText label={t('Result')} text={card.result} onLink={openLink} />
        <CardText label={t('Reason')} text={card.reason} onLink={openLink} />
        {links.length > 0 ? (
          <View style={styles.section}>
            <Text accessibilityRole="header" style={[typeScale.headerTitle, { color: p.ink }]}>{t('Links')}</Text>
            {links.map(link => (
              <Pressable key={link.url} accessibilityRole="link" onPress={() => void openLink(link.url)} style={styles.link}>
                <Text style={[typeScale.rowName, { color: p.accent, textDecorationLine: 'underline' }]}>{link.label}</Text>
              </Pressable>
            ))}
          </View>
        ) : null}
        <CardText label={t('Brief')} text={card.brief} onLink={openLink} />
        {linkError ? <Text accessibilityRole="alert" style={[typeScale.small, { color: p.danger }]}>{t('Could not open the link.')}</Text> : null}
        {editable ? (
          <View style={styles.actions}>
            {card.status === 'review' ? <BoardButton label={t('Move to Done')} disabled={busy} onPress={() => void onAction(boardActions.move(card.id, 'done'))} /> : null}
            <BoardButton label={t('Cancel card')} tone="danger" disabled={busy}
              onPress={() => confirmDanger(t('Cancel this card?'), t('Cancel card'), () => void onAction(boardActions.cancel(card.id)))} />
          </View>
        ) : null}
        {history.length > 0 ? (
          <View style={styles.section}>
            <Text accessibilityRole="header" style={[typeScale.headerTitle, { color: p.ink }]}>{t('Notes')}</Text>
            {history.map((note, index) => (
              <View key={`${note.at}:${index}`} style={[styles.note, { borderColor: p.line2 }]}>
                <NoteText note={note} author={nameOf(note.by ?? 'user')} onLink={openLink} />
              </View>
            ))}
          </View>
        ) : null}
        {editable ? (
          <View style={styles.section}>
            <Text accessibilityRole="header" style={[typeScale.headerTitle, { color: p.ink }]}>{t('Add a note')}</Text>
            <TextInput accessibilityLabel={t('Add a note')} value={draft} onChangeText={setDraft} editable={!busy} multiline
              placeholder={t('Write a note')} placeholderTextColor={p.ink2}
              style={[typeScale.bubble, styles.input, { color: p.ink, backgroundColor: p.card, borderColor: p.line2 }]} />
            <View style={styles.actions}>
              <BoardButton label={t('Send note')} tone="primary" disabled={busy || draft.trim() === ''} onPress={() => void send()} />
            </View>
          </View>
        ) : null}
      </ScrollView>
    </KeyboardAvoidingView>
  )
}

function ColumnHeader({ status, count }: { status: BoardCard['status']; count: number }) {
  const { p } = useTheme()
  return (
    <View style={styles.columnHeader}>
      <Text accessibilityRole="header" style={[typeScale.headerTitle, { color: p.ink }]}>{t(labels[status])}</Text>
      <Text style={[typeScale.caption, { color: p.ink2 }]}>{count}</Text>
    </View>
  )
}

export function Board({ navigation, route }: { navigation: { goBack: () => void }; route?: { params?: { cardId?: string } } }) {
  const { computer } = useTeam()
  return <BoardPage key={computer?.hostDeviceId} cardId={route?.params?.cardId} onBack={() => navigation.goBack()} />
}

function BoardPage({ onBack, cardId }: { onBack: () => void; cardId?: string }) {
  const { call, linked, online, error: linkError } = useTeam()
  const connected = linked ?? online
  const { p } = useTheme()
  const insets = useSafeAreaInsets()
  const { width } = useWindowDimensions()
  const showColumns = width - insets.left - insets.right >= 880
  const [state, setState] = useState<BoardState | null>(null)
  const [selected, setSelected] = useState<string | null>(cardId ?? null)
  useEffect(() => { if (cardId !== undefined) setSelected(cardId) }, [cardId])
  const [showDone, setShowDone] = useState(false)
  const [busy, setBusy] = useState(false)
  const [stale, setStale] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const latest = useRef<BoardState | null>(null)
  const pending = useRef(false)
  const seen = useRef<string | null>(null)
  const liveConnection = useRef(connected)
  liveConnection.current = connected

  const run = useCallback(async (action?: BoardWrite) => {
    const current = latest.current
    if (!liveConnection.current || pending.current || (action !== undefined && (current === null || current.readOnly))) return false
    pending.current = true
    setBusy(true)
    setError(null)
    try {
      const next = action !== undefined && current !== null ? await writeBoard(call, current, action) : await readBoard(call)
      latest.current = next
      setState(next)
      setStale(false)
      return true
    } catch (failure) {
      setError(boardErrorText(failure))
      latest.current = null
      setStale(true)
      if (action !== undefined && liveConnection.current) {
        const next = await readBoard(call).catch(() => null)
        if (next !== null) {
          latest.current = next
          setState(next)
          setStale(false)
        }
      }
      return false
    } finally {
      pending.current = false
      setBusy(false)
    }
  }, [call])

  useEffect(() => {
    if (connected) void run()
  }, [connected, run])
  useEffect(() => {
    const subscription = AppState.addEventListener('change', status => { if (status === 'active') void run() })
    return () => subscription.remove()
  }, [run])

  const board = useMemo(() => state === null ? null : boardColumns(state), [state])
  const canWrite = connected && !stale && state !== null && !state.readOnly
  const notice = !connected ? (linkError ?? t('Connecting to the computer…')) : state?.readOnly ? boardReadOnlyText() : null
  const selectedCard = selected === null ? undefined : state?.cards[selected]
  useEffect(() => {
    if (!canWrite || busy || selectedCard?.unread !== true || seen.current === selectedCard.id) return
    seen.current = selectedCard.id
    void run(boardActions.seen(selectedCard.id))
  }, [busy, canWrite, run, selectedCard])
  const nameOf = (id: string) => id === 'user' ? t('You') : state?.bots.find(bot => bot.id === id)?.name ?? id
  const openCard = (card: BoardCard) => {
    seen.current = null
    setSelected(card.id)
  }
  const renderCard = ({ item }: { item: BoardCard }) => <CardRow card={item} assignee={nameOf(item.assignee)} onOpen={() => openCard(item)} />
  const done = board?.done.length ?? 0
  const hasOpenCards = board?.columns.some(column => column.cards.length > 0)
  const tabs = [{ done: false, label: t('Open cards') }, { done: true, label: t('Done ({count})', { count: done }) }]
  const emptyColumn = <Text style={[typeScale.small, { color: p.ink2 }]}>{t('No cards')}</Text>
  return (
    <SafeAreaView style={[styles.fill, { backgroundColor: p.main }]}>
      <BackRow title={t('Board')} onBack={onBack} />
      <View style={styles.toolbar}>
        <View accessibilityRole="tablist" style={[styles.tabs, { backgroundColor: p.hover }]}>
          {tabs.map(tab => (
            <Pressable key={tab.done ? 'done' : 'open'} accessibilityRole="tab" accessibilityState={{ selected: showDone === tab.done }}
              onPress={() => setShowDone(tab.done)} style={[styles.tab, showDone === tab.done && { backgroundColor: p.card }]}>
              <Text style={[typeScale.small, { color: p.ink, fontWeight: showDone === tab.done ? '600' : '400' }]}>{tab.label}</Text>
            </Pressable>
          ))}
        </View>
        <Pressable accessibilityRole="button" accessibilityLabel={t('Refresh board')} disabled={!connected || busy}
          onPress={() => void run()} style={styles.refresh}>
          {busy ? <ActivityIndicator size="small" color={p.accent} /> : <Text style={[typeScale.small, { color: connected ? p.accent : p.ink2 }]}>{t('Refresh')}</Text>}
        </Pressable>
      </View>
      {notice ? <BoardMessage text={notice} /> : null}
      {error ? <BoardMessage text={error} error /> : null}
      {board === null ? (
        connected && !error ? <BoardMessage text={t('Loading board…')} /> : null
      ) : showDone ? (
        <FlatList style={styles.fill} data={board.done} keyExtractor={card => card.id} renderItem={renderCard} contentContainerStyle={styles.doneList}
          ListEmptyComponent={<BoardMessage text={t('No completed cards.')} />} />
      ) : !hasOpenCards ? <BoardMessage text={t('No open cards.')} /> : showColumns ? (
        <View style={styles.columns}>
          {board.columns.map(column => (
            <View key={column.status} style={styles.column}>
              <ColumnHeader status={column.status} count={column.cards.length} />
              <FlatList style={styles.fill} data={column.cards} keyExtractor={card => card.id} renderItem={renderCard}
                contentContainerStyle={styles.columnCards} ListEmptyComponent={emptyColumn} />
            </View>
          ))}
        </View>
      ) : (
        <SectionList style={styles.fill} sections={board.columns.map(({ status, cards }) => ({ key: status, status, data: cards }))}
          renderSectionHeader={({ section }) => <ColumnHeader status={section.status} count={section.data.length} />}
          renderSectionFooter={({ section }) => section.data.length === 0 ? emptyColumn : null}
          keyExtractor={card => card.id} renderItem={renderCard} stickySectionHeadersEnabled={false} contentContainerStyle={styles.stackedColumns} />
      )}
      {selected !== null ? (
        <Modal visible animationType="slide" presentationStyle="pageSheet" allowSwipeDismissal statusBarTranslucent navigationBarTranslucent
          onRequestClose={() => setSelected(null)}>
          <Sheet>
            <SafeAreaView style={styles.fill} edges={['left', 'right', 'bottom']}>
              <SheetHeader title={t('Card details')}
                left={{ label: t('Refresh'), onPress: () => void run(), disabled: !connected || busy }}
                right={{ label: t('Close'), onPress: () => setSelected(null), strong: true }} />
              {selectedCard === undefined ? <BoardMessage text={error ?? t('This card is no longer available.')} error={error !== null} />
                : <CardDetail key={selectedCard.id} card={selectedCard} nameOf={nameOf} canWrite={canWrite} busy={busy} notice={notice} error={error} onAction={run} />}
            </SafeAreaView>
          </Sheet>
        </Modal>
      ) : null}
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  toolbar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingVertical: 8, gap: 8 },
  tabs: { flexDirection: 'row', flexShrink: 1, borderRadius: radius.card, padding: 2 },
  tab: { minHeight: 44, flexShrink: 1, justifyContent: 'center', borderRadius: radius.row, paddingHorizontal: 12, paddingVertical: 6 },
  refresh: { minHeight: 48, minWidth: 56, alignItems: 'center', justifyContent: 'center' },
  message: { paddingHorizontal: 16, paddingVertical: 10 },
  columns: { flex: 1, flexDirection: 'row', paddingHorizontal: 16, gap: 12 },
  column: { flex: 1, minWidth: 0 },
  columnCards: { paddingBottom: 16 },
  stackedColumns: { paddingHorizontal: 16, paddingBottom: 16 },
  columnHeader: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 10 },
  doneList: { padding: 16 },
  card: { borderRadius: radius.card, borderWidth: StyleSheet.hairlineWidth, padding: 12, gap: 5, marginBottom: 8 },
  cardHeading: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  unread: { width: 8, height: 8, borderRadius: 4, marginTop: 7 },
  detail: { padding: 18, paddingBottom: 20, gap: 20 },
  section: { gap: 8 },
  note: { borderTopWidth: StyleSheet.hairlineWidth, gap: 5, paddingTop: 8 },
  input: { minHeight: 80, maxHeight: 172, borderWidth: 1, borderRadius: radius.input, padding: 10, textAlignVertical: 'top' },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  button: { minHeight: 48, minWidth: 48, justifyContent: 'center', paddingHorizontal: 12, paddingVertical: 8, borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.input },
  askOption: { flexDirection: 'row', justifyContent: 'flex-start', alignItems: 'center', gap: 8, borderWidth: 1 },
  askOptionLabel: { flexShrink: 1, fontWeight: '600' },
  markdownBold: { fontWeight: '600' },
  markdownItalic: { fontStyle: 'italic' },
  link: { minHeight: 48, justifyContent: 'center' },
})
