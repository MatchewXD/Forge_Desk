// One line on the Now page (Forge #202): "Today: Gym, Heavy A (Chest + arms)" or "Rest day", plus
// "Eat now: Lunch: Cold grain bowl (container 3)" at meal times. Rules in HealthRepository.
import { useEffect, useState } from 'react'
import { mealLine, type HealthToday } from '@shared/db/health.ts'

const api = window.forge

export function HealthStrip(props: { onOpen?: () => void }): React.JSX.Element | null {
  const [h, setH] = useState<HealthToday | null>(null)
  useEffect(() => {
    let live = true
    const load = (): void => {
      api.health.today().then(
        (d) => live && setH(d),
        () => undefined
      )
    }
    load()
    const off = api.onExternalChange(load)
    const t = setInterval(load, 60_000)
    return () => {
      live = false
      off()
      clearInterval(t)
    }
  }, [])
  if (!h) return null
  const w = h.workout
  const gym =
    w.kind === 'gym' && w.routine
      ? `Today: Gym, ${w.routine.name} (${w.routine.focus})`
      : w.kind === 'done'
        ? `Gym done${w.routine ? `: ${w.routine.name}` : ''}`
        : w.kind === 'skipped'
          ? 'Gym skipped today'
          : 'Rest day'
  return (
    <button type="button" className={`health-strip${h.eatNow ? ' eat' : ''}`} onClick={props.onOpen} title="Open the Health page">
      <span>{gym}</span>
      {h.eatNow ? <b>Eat now: {mealLine(h.eatNow)}</b> : h.nextMeal ? <span className="muted">Next meal {h.nextMeal.time}: {mealLine(h.nextMeal)}</span> : null}
    </button>
  )
}
