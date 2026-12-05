pub(crate) fn date(s: &str) -> bool {
    let mut parts = s.split('-');
    let mut digits = |width| {
        parts
            .next()
            .filter(|part| part.len() == width && part.bytes().all(|b| b.is_ascii_digit()))
            .and_then(|part| part.parse::<u32>().ok())
    };
    let (Some(year), Some(month), Some(day)) = (digits(4), digits(2), digits(2)) else {
        return false;
    };
    let last = match month {
        2 if year.is_multiple_of(400) || year.is_multiple_of(4) && !year.is_multiple_of(100) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        _ => return false,
    };
    parts.next().is_none() && (1..=last).contains(&day)
}

pub(crate) fn timestamp(text: &str) -> bool {
    let Some((date_text, time)) = text.split_once(' ') else {
        return false;
    };
    let [h1, h2, b':', m1, m2, b':', s1, s2] = time.as_bytes() else {
        return false;
    };
    date(date_text)
        && [h1, h2, m1, m2, s1, s2].iter().all(|b| b.is_ascii_digit())
        && &time[..2] <= "23"
        && &time[3..5] <= "59"
        && &time[6..] <= "59"
}
