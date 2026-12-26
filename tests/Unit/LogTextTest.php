<?php

use Illuminate\Database\QueryException;
use Rishadblack\SyllooAppBase\Support\LogText;

it('gives the database\'s reason without the values of the query', function () {
    $exception = new QueryException('sqlite', 'insert into users (name) values (?)', ['Rahima Begum'], new PDOException('disk is full'));

    expect($exception->getMessage())->toContain('Rahima Begum')
        ->and(LogText::reason($exception))->toBe('Database: disk is full');
});

it('leaves out the question part of an address and stays short', function () {
    expect(LogText::reason(new RuntimeException('cURL error 28 for https://erp.test/v1/customer?mobile=01711000999')))
        ->toBe('cURL error 28 for https://erp.test/v1/customer')
        ->and(LogText::address('https://erp.test/a.jpg?token=secret'))->toBe('https://erp.test/a.jpg')
        ->and(mb_strlen(LogText::reason(new RuntimeException(str_repeat('x', 900)))))->toBe(LogText::MAX_LENGTH + 3);
});
