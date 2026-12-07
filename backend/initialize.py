"""Initialize the private Google spreadsheet using the backend Google identity."""

import argparse

from .sheets import SheetError, SheetStore, spreadsheet_id_from_input


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('spreadsheet', help='Google Sheets link or spreadsheet ID')
    args = parser.parse_args()
    try:
        spreadsheet_id = spreadsheet_id_from_input(args.spreadsheet)
        created = SheetStore(spreadsheet_id).initialize()
    except (ValueError, SheetError) as error:
        parser.exit(1, f'{error}\n')
    print('Spreadsheet initialized.' if created else 'Spreadsheet already initialized.')


if __name__ == '__main__':
    main()
