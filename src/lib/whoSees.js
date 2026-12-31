// Who can see this phone, in words, for the shell's reminders. From the
// worklet's sharing:audience: { circles: [{ name, people, computers }], people,
// computers }, only circles this phone shares with. null when nobody can.
//
//   3 people in Family and 1 person in Friends
//   9 people and 1 computer in 5 circles
const count = (n, one, many) => (n ? [`${n} ${n === 1 ? one : many}`] : [])
const who = ({ people, computers }) => [...count(people, 'person', 'people'), ...count(computers, 'computer', 'computers')].join(' and ')

function whoSees (audience) {
  const circles = (audience?.circles ?? []).filter((c) => c.people || c.computers)
  if (!circles.length) return null
  if (circles.length > 3) return `${who(audience)} in ${circles.length} circles`
  const each = circles.map((c) => `${who(c)} in ${c.name}`)
  return each.length === 1 ? each[0] : `${each.slice(0, -1).join(', ')} and ${each[each.length - 1]}`
}

module.exports = { whoSees }
