<?php

if (!function_exists('faculty_dashboard_request_stats')) {
    /**
     * @param array<int, array<string, mixed>> $requests
     * @return array{total:int, waiting:int, approved:int, on_loan:int, declined:int, overdue:int}
     */
    function faculty_dashboard_request_stats(array $requests): array
    {
        $stats = [
            'total' => count($requests),
            'waiting' => 0,
            'approved' => 0,
            'on_loan' => 0,
            'declined' => 0,
            'overdue' => 0,
        ];

        foreach ($requests as $request) {
            switch (strtolower(trim((string)($request['status'] ?? '')))) {
                case 'waiting':
                    $stats['waiting']++;
                    break;
                case 'approved':
                    $stats['approved']++;
                    break;
                case 'on loan':
                    $stats['on_loan']++;
                    break;
                case 'declined':
                    $stats['declined']++;
                    break;
                case 'overdue':
                    $stats['overdue']++;
                    break;
            }
        }

        return $stats;
    }
}
