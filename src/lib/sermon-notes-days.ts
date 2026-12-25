// Days on which sermon notes are shown: every Sunday, Good Friday and Christmas Day.
// Pass a Date already shifted to South African time.

// Easter Sunday for any year (Gregorian calculation); Good Friday is two days before.
function easterSunday(year: number) {
	const a = year % 19, b = Math.floor(year / 100), c = year % 100;
	const h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
	const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
	const n = h + l - 7 * Math.floor((a + 11 * h + 22 * l) / 451) + 114;
	return new Date(year, Math.floor(n / 31) - 1, (n % 31) + 1);
}

export function isSermonNotesDay(date: Date) {
	const goodFriday = easterSunday(date.getFullYear());
	goodFriday.setDate(goodFriday.getDate() - 2);
	const isSunday     = date.getDay() === 0;
	const isChristmas  = date.getMonth() === 11 && date.getDate() === 25;
	const isGoodFriday = date.toDateString() === goodFriday.toDateString();
	return isSunday || isChristmas || isGoodFriday;
}
