<?php

namespace Rishadblack\SyllooAppBase\Support;

use Illuminate\Database\QueryException;
use Illuminate\Support\Str;
use Throwable;

/**
 * What may be written to a log file: short, and never what a person typed or a record holds. A failed query names the
 * database's reason, not its values; an address loses its question (`?…`), which may hold a phone number or a token.
 */
class LogText
{
    public const MAX_LENGTH = 300;

    public static function reason(Throwable $exception): string
    {
        $message = $exception instanceof QueryException
            ? 'Database: '.($exception->getPrevious()?->getMessage() ?? 'the query failed')
            : $exception->getMessage();

        return Str::limit(trim(self::withoutQuestions($message)), self::MAX_LENGTH);
    }

    public static function address(string $url): string
    {
        return Str::limit(self::withoutQuestions($url), self::MAX_LENGTH);
    }

    private static function withoutQuestions(string $text): string
    {
        return (string) preg_replace('#(https?://[^\s?"\')]+)\?[^\s"\')]*#i', '$1', $text);
    }
}
